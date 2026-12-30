import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { Outlet } from "react-router-dom";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";


// Memories group through the real App route table (ALY-75.5, ALY-127.9; BR-06 group switch, AC-06, AC-04). Only the
// providers and guards are stubbed; memories is registered as v2-ready like a fresh boot.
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
        <div data-testid="app-shell"><Outlet /></div>
      </ConfirmProvider>
    ),
  };
});

// jsdom has no canvas: the force-graph engine module is mocked.
vi.mock("@v2/patterns/graph/adapters/force-graph", () => ({
  FORCE_GRAPH_CHUNK_MARKER: "mock-force-graph-marker",
  ForceGraphSurface: ({ data }: { data: { nodes: { id: string; label?: string }[] } }) => (
    <div data-testid="engine">{data.nodes.map((n) => n.label).join(",")}</div>
  ),
}));

const svc = vi.hoisted(() => ({
  list: vi.fn(), listPage: vi.fn(), getById: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), getTags: vi.fn(), getStats: vi.fn(),
}));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
const graphSvc = vi.hoisted(() => ({ getGraph: vi.fn(), getRelations: vi.fn() }));
vi.mock("@/services/memory-graph.service", () => ({ memoryGraphService: graphSvc }));
const graphV2Svc = vi.hoisted(() => ({ getFullGraph: vi.fn(), getMemoryContent: vi.fn() }));
vi.mock("@/services/memory-graph-v2.service", () => ({ memoryGraphV2Service: graphV2Svc }));

import App from "../App";

const memories = [
  { id: "m1", title: "Alpha decision", content: "Alpha body", tags: [], importance: "high", status: "active", accessCount: 0, createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-02-01T00:00:00Z" },
];
const stats = { total: 1, active: 1, archived: 0, relationsTotal: 0, avgRelationsPerMemory: 0, orphans: 1, topConnected: null };
const graphNode = { id: "g1", sector: "decisions", title: "Use Postgres", scope: "personal", importance: 50, accessCount: 0, pinned: false, createdAt: "2026-01-01T00:00:00Z", neighborCount: 0 };

const PATHS = ["/memories", "/memories/dashboard", "/memories/browse", "/memories/graph", "/memories/graph-v2"] as const;
interface Viewport {
  installViewport: (box: { height: number; width: number }) => () => void;
  installMatchMedia: (matches: boolean) => { restore: () => void };
  drainVirtualizer: () => Promise<void>;
}
let viewportHelpers: Viewport;
let restoreViewport: () => void;
let restoreMedia: () => void;
beforeEach(async () => {
  viewportHelpers = await vi.importActual<Viewport>("@v2/ui/__tests__/virtual-viewport");
  vi.clearAllMocks();
  localStorage.clear();
  restoreViewport = viewportHelpers.installViewport({ height: 800, width: 1000 });
  const restoreCoarse = viewportHelpers.installMatchMedia(true).restore;
  // Desktop: the reader's md breakpoint (min-width) matches, as at 1852px.
  window.matchMedia = ((query: string) => ({
    matches: /min-width/.test(query), media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  restoreMedia = restoreCoarse;
  svc.list.mockResolvedValue(memories);
  svc.listPage.mockResolvedValue({ rows: memories, total: 1 });
  svc.getById.mockResolvedValue(memories[0]);
  svc.getStats.mockResolvedValue(stats);
  svc.getTags.mockResolvedValue([]);
  graphV2Svc.getFullGraph.mockResolvedValue({ nodes: [graphNode], edges: [], stats: { totalNodes: 1, totalEdges: 0 } });
  graphSvc.getGraph.mockResolvedValue({ nodes: [], edges: [] });
});
afterEach(() => {
  cleanup();
  restoreViewport();
  restoreMedia();
  window.history.pushState({}, "", "/");
});
afterAll(async () => {
  await viewportHelpers.drainVirtualizer();
});

const open = (path: string) => {
  window.history.pushState({}, "", `/hq${path}`);
  return render(<App />);
};

describe("Memories group through the real route table (BR-06)", () => {
  // `/memories` and the legacy paths land on the reader (by replace); only `/memories/graph` is the full graph.
  it.each(PATHS)("%s renders the v2 group inside the shell", async (path) => {
    open(path);
    const isGraph = path === "/memories/graph";
    if (isGraph) {
      expect(await screen.findByRole("region", { name: "Memory graph" })).toBeInTheDocument();
    } else {
      // Only the first case pays the cold lazy-module transform (~1.4 s under load, measured; ~20 ms warm).
      const timeout = path === PATHS[0] ? 10_000 : undefined;
      expect(await screen.findByRole("complementary", { name: "Memories list" }, { timeout })).toBeInTheDocument();
    }
    expect(screen.getByTestId("app-shell")).toContainElement(screen.getByRole("heading", { name: /memories|graph/i }));
    expect(screen.queryByRole("tablist", { name: "Memories views" })).toBeNull();
    await waitFor(() => expect(window.location.pathname).toBe(isGraph ? "/hq/memories/graph" : "/hq/memories"));
  });

  it("renders the real v2 bodies, not a placeholder: the reader list and the full graph", async () => {
    const { unmount } = open("/memories");
    expect(await screen.findByRole("button", { name: /^Alpha decision/ })).toBeInTheDocument();
    unmount();
    open("/memories/graph");
    const graph = await screen.findByRole("region", { name: "Memory graph" });
    expect(await within(graph).findByTestId("engine")).toHaveTextContent("Use Postgres");
  });

  it("legacy paths redirect to the reader and ?search= becomes q", async () => {
    open("/memories/browse?search=alpha");
    await screen.findByRole("complementary", { name: "Memories list" });
    await waitFor(() => expect(window.location.search).toContain("q=alpha"));
    expect(window.location.pathname).toBe("/hq/memories");
  });

  it.each(PATHS)("%s ignores a stale value of the retired UI keys (AC-02)", async (path) => {
    localStorage.setItem("allye_ui_version", "v1");
    localStorage.setItem("allye_ui_route_overrides", JSON.stringify({ memories: "v1" }));
    open(path);
    const isGraph = path === "/memories/graph";
    if (isGraph) {
      expect(await screen.findByRole("region", { name: "Memory graph" })).toBeInTheDocument();
    } else {
      expect(await screen.findByRole("complementary", { name: "Memories list" })).toBeInTheDocument();
    }
    expect(screen.getByTestId("app-shell")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
