import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { Route, Routes, useLocation, useNavigationType } from "react-router-dom";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { drainVirtualizer, installMatchMedia, installViewport } from "@v2/ui/__tests__/virtual-viewport";
import { renderWithProviders } from "@/test/render";
import type { TMemory } from "@/types/memory.types";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// Memories group (ALY-127.9). `/memories` is the reader, `/memories/graph`
// the full-library graph, every legacy path redirects. Real hooks over mocked services.
const viewport = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => viewport.desktop }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));

// jsdom has no canvas: the force-graph engine module is mocked (a surface with one button per drawn node; the
// focused and selected node ids are exposed as attributes for the `?root=` regression, AC-10).
interface EngineData {
  nodes: { id: string; label?: string }[];
  onNodeClick?: (id: string) => void;
  focus?: { id: string } | null;
  selectedId?: string | null;
}
vi.mock("@v2/patterns/graph/adapters/force-graph", () => ({
  FORCE_GRAPH_CHUNK_MARKER: "mock-force-graph-marker",
  ForceGraphSurface: ({ data }: { data: EngineData }) => (
    <div data-testid="engine" data-focus={data.focus?.id ?? ""} data-selected={data.selectedId ?? ""}>
      {data.nodes.map((n) => (
        <button key={n.id} type="button" onClick={() => data.onNodeClick?.(n.id)}>
          {`node ${n.label}`}
        </button>
      ))}
    </div>
  ),
}));

const svc = vi.hoisted(() => ({
  list: vi.fn(),
  listPage: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  getTags: vi.fn(),
  getStats: vi.fn(),
}));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
const graphSvc = vi.hoisted(() => ({ getGraph: vi.fn(), getRelations: vi.fn() }));
vi.mock("@/services/memory-graph.service", () => ({ memoryGraphService: graphSvc }));
const graphV2Svc = vi.hoisted(() => ({ getFullGraph: vi.fn(), getMemoryContent: vi.fn() }));
vi.mock("@/services/memory-graph-v2.service", () => ({ memoryGraphV2Service: graphV2Svc }));
const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

import MemoriesGroup from "../MemoriesGroup";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code, message } } },
  });

const memory = (over: Partial<TMemory> & { id: string; title: string }): TMemory => ({
  content: `${over.title} body`,
  tags: [],
  importance: "medium",
  status: "active",
  accessCount: 0,
  owned: true,
  createdAt: "2026-01-02T00:00:00Z",
  updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
  ...over,
});

const alpha = memory({ id: A, title: "Alpha decision", tags: ["decision"], importance: "high" });
const beta = memory({ id: B, title: "Beta snippet", tags: ["snippet"], importance: "low" });
const all = [alpha, beta];

const node = (id: string, title: string) => ({
  id, sector: "decisions", title, scope: "personal", importance: 50, accessCount: 0, pinned: false,
  createdAt: new Date().toISOString(), neighborCount: 0,
});

function Where() {
  const location = useLocation();
  const type = useNavigationType();
  return (
    <>
      <output data-testid="loc">{location.pathname + location.search}</output>
      <output data-testid="nav">{type}</output>
    </>
  );
}
const loc = () => screen.getByTestId("loc").textContent;

function show(entry = "/memories") {
  return renderWithProviders(
    <ConfirmProvider>
      <Where />
      <Routes>
        <Route path="/memories/*" element={<MemoriesGroup />} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { basename: "/hq", initialEntries: [`/hq${entry}`] } },
  );
}

let restoreViewport: () => void;
let restoreMedia: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem("allye_current_team_id", "team-1");
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "T" } };
  viewport.desktop = true;
  restoreViewport?.();
  restoreMedia?.();
  restoreViewport = installViewport({ height: 800, width: 1000 });
  restoreMedia = installMatchMedia(false).restore;
  svc.list.mockResolvedValue(all);
  svc.listPage.mockResolvedValue({ rows: all, total: 2 });
  svc.getById.mockImplementation(async (id: string) => all.find((m) => m.id === id));
  svc.getStats.mockResolvedValue({ total: 2, relationsTotal: 1 });
  svc.getTags.mockResolvedValue([]);
  svc.delete.mockResolvedValue(undefined);
  graphSvc.getRelations.mockResolvedValue({ memoryId: A, outgoing: [], incoming: [] });
  // The reader's lens (ALY-128.2, `lens=1` on desktop): Alpha's neighbourhood.
  graphSvc.getGraph.mockImplementation(async (id: string) => ({
    rootMemoryId: id,
    nodes: [
      { id: A, title: "Alpha decision", tags: [], priorityScore: 0.9, createdAt: "", invalidatedAt: null, depth: id === A ? 0 : 1 },
      { id: B, title: "Beta snippet", tags: [], priorityScore: 0.2, createdAt: "", invalidatedAt: null, depth: id === B ? 0 : 1 },
    ],
    edges: [{ id: "e", sourceId: A, targetId: B, relationType: "similar", strength: 0.5, createdBy: "", createdAt: "", invalidatedAt: null }],
    stats: { totalNodes: 2, totalEdges: 1, maxDepthReached: 1 },
  }));
  graphV2Svc.getFullGraph.mockResolvedValue({
    nodes: [node(A, "Alpha decision"), node(B, "Beta snippet")],
    edges: [],
    stats: { totalNodes: 2, totalEdges: 0 },
  });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await drainVirtualizer();
});

describe("the reader landing (M1, M2, M13, AC-01, BR-01)", () => {
  it("the index renders the reader and replaces itself with the first memory (M13)", async () => {
    show("/memories");
    expect(await screen.findByRole("complementary", { name: "Memories list" })).toBeInTheDocument();
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}`));
    expect(screen.getByTestId("nav")).toHaveTextContent("REPLACE");
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
  });

  it("shows the top bar and the list without tabs, Overview or a Graph / List toggle (M1)", async () => {
    show("/memories");
    expect(await screen.findByRole("heading", { name: /memories/ })).toBeInTheDocument();
    expect((await screen.findAllByText("2")).length).toBeGreaterThan(0);
    expect(screen.getByRole("searchbox", { name: "search memories" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "new memory" })).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText("Overview")).toBeNull();
  });

  it("desktop: the loaded memory offers the lens, which opens next to the reader (ALY-128.2, AC-01)", async () => {
    const user = userEvent.setup();
    show(`/memories?memory=${A}`);
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open in lens" }));
    expect(loc()).toBe(`/memories?memory=${A}&lens=1`);
    expect(await screen.findByRole("region", { name: "Memory lens" })).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: "Neighbours" })).toBeInTheDocument();
  });

  it("new memory opens the create form through ?new=1 (M2)", async () => {
    const user = userEvent.setup();
    show("/memories");
    await user.click(await screen.findByRole("button", { name: "new memory" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(loc()).toContain("new=1");
  });

  it("mobile: the list is the page, a row opens the memory with a Back button (M12, M23)", async () => {
    viewport.desktop = false;
    const user = userEvent.setup();
    show("/memories");
    await user.click(await screen.findByRole("button", { name: /Alpha decision/ }));
    expect(loc()).toBe(`/memories?memory=${A}`);
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
    // The memory is loaded (its header row is rendered): no lens on mobile (BR-04).
    expect(screen.queryByRole("button", { name: /lens/i })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to memories" }));
    await waitFor(() => expect(loc()).toBe("/memories"));
    expect(await screen.findByRole("button", { name: /Beta snippet/ })).toBeInTheDocument();
  });
});

describe("refetch on focus and visibility (AC-17, D-30)", () => {
  it("refetches the loaded list when the tab becomes visible and the list is older than 30 s, not before", async () => {
    show("/memories");
    await screen.findByRole("heading", { name: /^Alpha decision/ });
    const calls = () => svc.listPage.mock.calls.length;
    const before = calls();
    // Fresh: a visibility change does nothing.
    act(() => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {});
    expect(calls()).toBe(before);
    // Stale: the clock moves past the stale time.
    const real = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: real + 31_000 });
    act(() => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(calls()).toBeGreaterThan(before));
  });
});

describe("refetch on window focus (AC-17, D-30)", () => {
  it("refetches the stale list once on focus and never the detail", async () => {
    show("/memories");
    await screen.findByRole("heading", { name: /^Alpha decision/ });
    const before = svc.listPage.mock.calls.length;
    const detailBefore = svc.getById.mock.calls.length;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(svc.listPage.mock.calls.length).toBe(before + 1));
    await act(async () => {});
    expect(svc.listPage.mock.calls.length).toBe(before + 1);
    expect(svc.getById.mock.calls.length).toBe(detailBefore);
  });

  it("does not refetch a fresh list on focus", async () => {
    show("/memories");
    await screen.findByRole("heading", { name: /^Alpha decision/ });
    const before = svc.listPage.mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {});
    expect(svc.listPage.mock.calls.length).toBe(before);
  });
});

describe("legacy paths redirect (replace) to the reader (AC-04, M13)", () => {
  it.each(["/memories/browse", "/memories/browse/", "/memories/dashboard", "/memories/graph-v2", "/memories/nope/deep"])(
    "%s lands on /memories by replacing the entry",
    async (path) => {
      show(path);
      expect(await screen.findByRole("complementary", { name: "Memories list" })).toBeInTheDocument();
      await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}`));
      expect(screen.getByTestId("nav")).toHaveTextContent("REPLACE");
      expect(screen.queryByRole("region", { name: "Memory graph" })).toBeNull();
    },
  );

  it("reads ?search= as q", async () => {
    show("/memories/browse?search=alpha");
    await waitFor(() => expect(loc()).toContain("q=alpha"));
    expect(loc()).not.toContain("search=");
    await waitFor(() => expect(svc.listPage).toHaveBeenCalledWith(expect.objectContaining({ query: "alpha" })));
  });

  it("maps a valid graph-v2 ?root= to memory and lens", async () => {
    show(`/memories/graph-v2?root=${C}`);
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${C}&lens=1`));
  });

  it.each(["../x", "%2e%2e", "", `${C}&root=${B}`])("ignores root=%s", async (root) => {
    show(`/memories/graph-v2?root=${root}`);
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}`));
  });
});

// ALY-128.3 regression of the Spec 1 redirects (AC-10, D-36): no new redirect code, these pin what exists.
describe("graph-v2 links land on the reader with the lens (AC-10)", () => {
  it("/memories/graph-v2?root=<uuid>&search=x replaces to /memories?memory=<uuid>&q=x&lens=1 and opens the lens on desktop", async () => {
    show(`/memories/graph-v2?root=${A}&search=x`);
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}&q=x&lens=1`));
    expect(screen.getByTestId("nav")).toHaveTextContent("REPLACE");
    expect(await screen.findByRole("region", { name: "Memory lens" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
    await waitFor(() => expect(svc.listPage).toHaveBeenCalledWith(expect.objectContaining({ query: "x" })));
    expect(screen.queryByRole("region", { name: "Memory graph" })).toBeNull();
  });

  it.each(["not-a-uuid", ""])("an invalid or empty root (%j) is ignored: the search stays, no lens opens", async (root) => {
    show(`/memories/graph-v2?root=${root}&search=x`);
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}&q=x`));
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Memory lens" })).toBeNull();
  });

  it("on mobile the same redirect keeps memory, q and lens=1 in the URL, opens the memory page and shows no lens (BR-04)", async () => {
    viewport.desktop = false;
    show(`/memories/graph-v2?root=${A}&search=x`);
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}&q=x&lens=1`));
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to memories" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open in lens" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Memory lens" })).toBeNull();
  });

  it("/memories/graph?root=<uuid> keeps focusing that memory in the full graph", async () => {
    show(`/memories/graph?root=${B}`);
    const graph = await screen.findByRole("region", { name: "Memory graph" });
    const engine = await within(graph).findByTestId("engine");
    await waitFor(() => expect(engine).toHaveAttribute("data-focus", B));
    expect(engine).toHaveAttribute("data-selected", B);
    expect(loc()).toBe(`/memories/graph?root=${B}`);
  });
});

describe("Open full graph and the way back (AC-09, BR-05, D-36)", () => {
  it("the reader's More menu opens /memories/graph focused on the memory, by a push", async () => {
    const user = userEvent.setup();
    show(`/memories?memory=${A}`);
    await screen.findByRole("heading", { name: /^Alpha decision/ });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open full graph" }));
    await waitFor(() => expect(loc()).toBe(`/memories/graph?root=${A}`));
    expect(screen.getByTestId("nav")).toHaveTextContent("PUSH");
    expect(await screen.findByRole("region", { name: "Memory graph" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Memories list" })).toBeNull();
  });

  it("a viewer's More menu offers Open full graph without Delete", async () => {
    const user = userEvent.setup();
    auth.current = { ...roleAuth("viewer"), user: { id: "u1", name: "T" } };
    show(`/memories?memory=${A}`);
    await screen.findByRole("heading", { name: /^Alpha decision/ });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Open full graph" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });

  it("the lens's open full graph opens /memories/graph focused on the memory", async () => {
    const user = userEvent.setup();
    show(`/memories?memory=${A}&lens=1`);
    const lens = await screen.findByRole("region", { name: "Memory lens" });
    await user.click(within(lens).getByRole("button", { name: /open full graph/i }));
    await waitFor(() => expect(loc()).toBe(`/memories/graph?root=${A}`));
    expect(screen.getByTestId("nav")).toHaveTextContent("PUSH");
    expect(await screen.findByRole("region", { name: "Memory graph" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Memory lens" })).toBeNull();
  });

  it("/memories/graph shows a ← memories link back to the reader on the root memory, and keeps its controls", async () => {
    const user = userEvent.setup();
    show(`/memories/graph?root=${B}`);
    await screen.findByTestId("engine");
    const graph = screen.getByRole("region", { name: "Memory graph" });
    expect(within(graph).getByRole("tab", { name: "List view" })).toBeInTheDocument();
    expect(within(graph).getByRole("searchbox", { name: "Search memories" })).toBeInTheDocument();
    const back = screen.getByRole("link", { name: "Back to memories" });
    expect(back).toHaveTextContent("memories");
    expect(back).toHaveAttribute("href", `/hq/memories?memory=${B}`);
    await user.click(back);
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${B}`));
    expect(await screen.findByRole("heading", { name: /^Beta snippet/ })).toBeInTheDocument();
  });

  it("without a valid root the back link goes to /memories", async () => {
    show("/memories/graph?root=../x");
    await screen.findByRole("region", { name: "Memory graph" });
    expect(screen.getByRole("link", { name: "Back to memories" })).toHaveAttribute("href", "/hq/memories");
  });

  it("mobile: the memory page's More menu opens the full graph, and ← memories returns to that memory's page", async () => {
    viewport.desktop = false;
    const user = userEvent.setup();
    show("/memories");
    await user.click(await screen.findByRole("button", { name: /Alpha decision/ }));
    await screen.findByRole("heading", { name: /^Alpha decision/ });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open full graph" }));
    await waitFor(() => expect(loc()).toBe(`/memories/graph?root=${A}`));
    expect(await screen.findByRole("region", { name: "Memory graph" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Back to memories" }));
    await waitFor(() => expect(loc()).toBe(`/memories?memory=${A}`));
    expect(await screen.findByRole("heading", { name: /^Alpha decision/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to memories" })).toBeInTheDocument();
  });
});

describe("the full graph at /memories/graph (D-18, AC-22, M24, M25)", () => {
  async function openGraph(entry = "/memories/graph") {
    show(entry);
    const graph = await screen.findByRole("region", { name: "Memory graph" });
    expect(await within(graph).findByTestId("engine")).toBeInTheDocument();
    return graph;
  }

  it("renders the graph with its controls and stays on /memories/graph, keeping ?root= (M24, M25)", async () => {
    const graph = await openGraph(`/memories/graph?root=${B}`);
    expect(loc()).toBe(`/memories/graph?root=${B}`);
    expect(within(graph).getByRole("tab", { name: "List view" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Memories list" })).toBeNull();
  });

  it("a node opens the reader at /memories?memory=<id>", async () => {
    const user = userEvent.setup();
    const graph = await openGraph();
    await user.click(await within(graph).findByRole("button", { name: "node Beta snippet" }));
    expect(loc()).toBe(`/memories?memory=${B}`);
    expect(await screen.findByRole("heading", { name: /^Beta snippet/ })).toBeInTheDocument();
  });

  it("new memory opens the reader's create form at /memories?new=1", async () => {
    const user = userEvent.setup();
    await openGraph();
    await user.click(screen.getByRole("button", { name: "New memory" }));
    expect(loc()).toBe("/memories?new=1");
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("a list row of the graph's List view opens the reader", async () => {
    const user = userEvent.setup();
    await openGraph();
    await user.click(screen.getByRole("tab", { name: "List view" }));
    const list = await screen.findByRole("region", { name: "Memories list" });
    await user.click(await within(list).findByRole("button", { name: /^Alpha decision/ }));
    expect(loc()).toBe(`/memories?memory=${A}`);
  });

  const openDelete = async (user: ReturnType<typeof userEvent.setup>, title: string) => {
    await openGraph();
    await user.click(screen.getByRole("tab", { name: "List view" }));
    await user.click(await screen.findByRole("button", { name: `Actions for ${title}` }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  };

  it("delete from the List view asks Delete Memory? naming the memory, then deletes and toasts", async () => {
    const user = userEvent.setup();
    await openDelete(user, "Alpha decision");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete Memory?")).toBeInTheDocument();
    expect(within(dialog).getByText(/Alpha decision/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(svc.delete).toHaveBeenCalledWith(A));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Memory deleted"));
  });

  it("on mobile the same Delete Memory? confirm names the memory with Cancel and Delete (M11)", async () => {
    viewport.desktop = false;
    const user = userEvent.setup();
    await openDelete(user, "Alpha decision");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete Memory?")).toBeInTheDocument();
    expect(within(dialog).getByText(/Alpha decision/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(svc.delete).not.toHaveBeenCalled();
  });

  it("a rejected delete toasts the server message and does not report success", async () => {
    const user = userEvent.setup();
    svc.delete.mockRejectedValue(coded(403, "memories.forbidden", "You cannot delete this memory"));
    await openDelete(user, "Alpha decision");
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(JSON.stringify(toasts.error.mock.calls)).toContain("You cannot delete this memory"));
    expect(toasts.success).not.toHaveBeenCalledWith("Memory deleted");
  });
});
