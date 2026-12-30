import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import type { ReactElement, ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ForceGraphData, GraphEngineSurfaceProps } from "@v2/patterns/graph/types";
import { drainVirtualizer, installMatchMedia, installViewport } from "@v2/ui/__tests__/virtual-viewport";
import { renderWithProviders } from "@/test/render";
import { nodeRadius } from "@/lib/memory-graph-v2/layout-2d";
import type { TMemory } from "@/types/memory.types";

import { MemoriesV2Context, type MemoriesV2ContextValue } from "../contracts";

// Memory graph screen (ALY-75.4b). Real hooks over mocked services; the
// force-graph engine module is mocked (jsdom has no canvas), as patterns/graph/__tests__/lazy-engines.test.tsx does.
const viewport = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => viewport.desktop }));

const engine = vi.hoisted(() => ({ last: null as unknown as ForceGraphData, renders: 0 }));
vi.mock("@v2/patterns/graph/adapters/force-graph", async () => {
  const { useEffect } = await import("react");
  return {
    FORCE_GRAPH_CHUNK_MARKER: "mock-force-graph-marker",
    ForceGraphSurface({ data, connect }: GraphEngineSurfaceProps<ForceGraphData>) {
      engine.last = data;
      engine.renders += 1;
      useEffect(() => connect({ fit: vi.fn(), zoomTo: vi.fn(), center: vi.fn(), panBy: vi.fn() }), [connect]);
      return (
        <div data-testid="engine">
          {data.nodes.map((n) => (
            <button
              key={n.id}
              type="button"
              aria-label={`node ${n.label}`}
              onClick={() => data.onNodeClick?.(n.id)}
              onMouseEnter={() => data.onNodeHover?.({ id: n.id, x: 10, y: 10 })}
              onMouseLeave={() => data.onNodeHover?.(null)}
            />
          ))}
        </div>
      );
    },
  };
});

const graphV2Svc = vi.hoisted(() => ({ getFullGraph: vi.fn(), getMemoryContent: vi.fn() }));
vi.mock("@/services/memory-graph-v2.service", () => ({ memoryGraphV2Service: graphV2Svc }));
const svc = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));

import { MemoryGraph } from "../MemoryGraph";

const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const node = (id: string, sector: string, title: string | null, over: Record<string, unknown> = {}) => ({
  id, sector, title, scope: "personal", importance: 0.5, accessCount: 0, pinned: false, createdAt: ago(10), neighborCount: 2, ...over,
});
const edge = (source: string, target: string, type: string, strength: number, invalidatedAt: string | null = null) => ({
  source, target, type, strength, invalidatedAt,
});

const n1 = node("n1", "decisions", "Use Postgres", { accessCount: 40, importance: 0.9, createdAt: ago(1), neighborCount: 3 });
const n2 = node("n2", "decisions", "Adopt Zod", { scope: "team", createdAt: ago(400) });
const n3 = node("n3", "knowledge", "Zod schemas notes");
const n4 = node("n4", "incidents", "Outage Friday", { scope: "team" });
const n5 = node("n5", "preferences", "Prefer tabs");
const NODES = [n1, n2, n3, n4, n5];
const EDGES = [
  edge("n1", "n2", "similar", 0.9),
  edge("n1", "n3", "extends", 0.5),
  edge("n2", "n4", "caused_by", 0.2),
  edge("n3", "n5", "similar", 0.6),
  edge("n1", "n4", "supersedes", 0.8, ago(2)),
];
const graph = (nodes = NODES, edges = EDGES) => ({ nodes, edges, stats: { totalNodes: nodes.length, totalEdges: edges.length } });

const memory = (id: string, title: string): TMemory => ({
  id, title, content: `${title} body`, tags: [], importance: "medium", status: "active", accessCount: 0,
  createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z",
});
const MEMORIES = NODES.map((n) => memory(n.id, n.title ?? ""));

const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status, statusText: "", headers: {}, config: {} as never, data: { error: { message: { code, message } } },
  });

const intents = vi.hoisted(() => ({ openMemory: vi.fn(), openCreate: vi.fn(), requestDelete: vi.fn() }));
const context: MemoriesV2ContextValue = intents;

function show(props: { rootId?: string; openId?: string | null; mobile?: boolean } = {}): ReturnType<typeof renderWithProviders> {
  const element = (rootId?: string, openId: string | null = props.openId ?? null): ReactElement => (
    <MemoriesV2Context.Provider value={context}>
      <MemoryGraph
        rootId={rootId}
        openId={openId}
        mobile={props.mobile ?? !viewport.desktop}
      />
    </MemoriesV2Context.Provider>
  );
  const view = renderWithProviders(element(props.rootId), { routerProps: { basename: "/hq", initialEntries: ["/hq/memories/graph"] } });
  return { ...view, rerender: (ui: ReactNode) => view.rerender(ui) } as ReturnType<typeof renderWithProviders>;
}

const nodeIds = () => engine.last.nodes.map((n) => n.id).sort();
const linkPairs = () => engine.last.links.map((l) => `${l.source}-${l.target}`).sort();
const waitForEngine = async () => {
  await screen.findByTestId("engine");
  await waitFor(() => expect(engine.last).toBeTruthy());
};
const setup = async (props: Parameters<typeof show>[0] = {}) => {
  const user = userEvent.setup();
  show(props);
  await waitForEngine();
  return user;
};
const optionsOpen = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "View options" }));
  return screen.findByRole("dialog");
};

let restoreViewport: () => void;
let restoreMedia: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  engine.last = null as unknown as ForceGraphData;
  viewport.desktop = true;
  restoreViewport?.();
  restoreMedia?.();
  restoreViewport = installViewport({ height: 800, width: 1000 });
  restoreMedia = installMatchMedia(false).restore;
  graphV2Svc.getFullGraph.mockResolvedValue(graph());
  svc.list.mockResolvedValue(MEMORIES);
});
afterAll(async () => {
  await drainVirtualizer();
});

describe("canvas data (M24, M38)", () => {
  it("draws the non-pinned nodes and the links between them; the strip node stays off the canvas", async () => {
    await setup();
    expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]);
    // invalidated n1-n4 and the strip link n3-n5 are not drawn
    expect(linkPairs()).toEqual(["n1-n2", "n1-n3", "n2-n4"]);
  });

  it("maps radius, opacity, halo, hollow, group and tone from the memory", async () => {
    await setup();
    const byId = new Map(engine.last.nodes.map((n) => [n.id, n]));
    const v1 = byId.get("n1")!;
    expect(v1.radius).toBe(nodeRadius({ ...n1 } as never, "neighbors"));
    expect(v1.tone).toBe("accent");
    expect(v1.group).toBe("decisions");
    expect(v1.hollow).toBe(false);
    expect(v1.halo).toBe(true); // the one hot node
    expect(engine.last.nodes.filter((n) => n.halo)).toHaveLength(1);
    expect(byId.get("n2")!.hollow).toBe(true); // team = hollow
    expect(byId.get("n3")!.tone).toBe("blue");
    expect(byId.get("n4")!.tone).toBe("red");
    expect(v1.opacity!).toBeGreaterThan(byId.get("n2")!.opacity!); // older memory fades
    expect(byId.get("n2")!.opacity!).toBeGreaterThanOrEqual(0.55);
  });

  it("styles links by relation type", async () => {
    await setup();
    const byPair = new Map(engine.last.links.map((l) => [`${l.source}-${l.target}`, l]));
    expect(byPair.get("n1-n3")!.tone).toBe("accent"); // extends
    expect(byPair.get("n2-n4")!.tone).toBe("red"); // caused_by
    expect(byPair.get("n2-n4")!.dashed).toBe(true);
  });

  it("shows the visible counts through the viewport", async () => {
    await setup();
    expect(await screen.findByText(/4 memories · 3 relations/)).toBeInTheDocument();
  });

  it("anchors the sector groups on the ring, with preferences off it", async () => {
    await setup();
    const groups = engine.last.groups!;
    expect(groups.map((g) => g.id).sort()).toEqual(["decisions", "incidents", "knowledge"]);
    groups.forEach((g) => {
      expect(g.anchor).toBeDefined();
      expect(g.halo).toBe(true);
    });
  });
});

describe("filters (M26, M27, M28)", () => {
  it("scope Team keeps the team memories (aria-pressed state follows)", async () => {
    const user = await setup();
    await user.click(screen.getByRole("tab", { name: "Team" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n2", "n4"]));
    expect(screen.getByRole("tab", { name: "Team" })).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("tab", { name: "Personal" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n1", "n3"]));
    await user.click(screen.getByRole("tab", { name: "Both" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]));
  });

  it("sector pills show the counts of every loaded node and toggle the sector; clear restores all", async () => {
    const user = await setup();
    const decisions = screen.getByRole("button", { name: "decisions 2" });
    expect(decisions).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "preferences 1" })).toBeInTheDocument();
    await user.click(decisions);
    await waitFor(() => expect(nodeIds()).toEqual(["n3", "n4"]));
    expect(screen.getByRole("button", { name: "decisions 2" })).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByRole("button", { name: "Clear sectors" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]));
    expect(screen.queryByRole("button", { name: "Clear sectors" })).not.toBeInTheDocument();
  });

  it("link density Strong keeps the strong links and hides the nodes left without a link; All restores", async () => {
    const user = await setup();
    const popover = await optionsOpen(user);
    await user.click(within(popover).getByRole("tab", { name: "Strong" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n1", "n2"]));
    expect(linkPairs()).toEqual(["n1-n2"]);
    await user.click(within(popover).getByRole("tab", { name: "All" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]));
  });

  it("Strongest keeps each node's strongest links", async () => {
    const user = await setup();
    const popover = await optionsOpen(user);
    await user.click(within(popover).getByRole("tab", { name: "Strongest" }));
    await waitFor(() => expect(engine.last.links.length).toBeGreaterThan(0));
    expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]);
  });

  it("Include invalidated adds the invalidated relation, drawn dotted", async () => {
    const user = await setup();
    const popover = await optionsOpen(user);
    await user.click(within(popover).getByRole("switch", { name: "Include invalidated relations" }));
    await waitFor(() => expect(linkPairs()).toContain("n1-n4"));
    expect(engine.last.links.find((l) => l.source === "n1" && l.target === "n4")!.dashed).toBe("dotted");
  });

  it("cluster mode Community groups by detected community instead of the ring", async () => {
    const user = await setup();
    const popover = await optionsOpen(user);
    await user.click(within(popover).getByRole("tab", { name: "Community" }));
    await waitFor(() => expect(engine.last.groups!.every((g) => g.anchor === undefined)).toBe(true));
    const groupIds = new Set(engine.last.groups!.map((g) => g.id));
    engine.last.nodes.forEach((n) => expect(groupIds.has(n.group!)).toBe(true));
    await user.click(within(popover).getByRole("tab", { name: "By sector" }));
    await waitFor(() => expect(engine.last.groups!.some((g) => g.anchor !== undefined)).toBe(true));
  });
});

describe("anchors and layout memory (M37, AC-01)", () => {
  it("the ring never moves while filtering, and groups / positions keep their identity", async () => {
    const user = await setup();
    const before = engine.last.groups!;
    const positions = engine.last.positions;
    expect(positions).toBeDefined();
    const anchors = (groups: typeof before) => Object.fromEntries(groups.map((g) => [g.id, g.anchor]));
    const reference = anchors(before);

    await user.click(screen.getByRole("button", { name: "decisions 2" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n3", "n4"]));
    await user.click(screen.getByRole("tab", { name: "Team" }));
    await waitFor(() => expect(nodeIds()).toEqual(["n4"]));

    expect(engine.last.groups).toBe(before);
    expect(anchors(engine.last.groups!)).toEqual(reference);
    expect(engine.last.positions).toBe(positions);
  });

  it("keeps the same position cache across Graph, List and back", async () => {
    const user = await setup();
    const positions = engine.last.positions;
    await user.click(screen.getByRole("tab", { name: "List view" }));
    await screen.findByRole("region", { name: "Memories list" });
    await user.click(screen.getByRole("tab", { name: "Graph view" }));
    await waitForEngine();
    await waitFor(() => expect(engine.last.positions).toBe(positions));
  });
});

describe("search (M29)", () => {
  it("highlights the matches without removing nodes, shows the index and Enter moves to the next match", async () => {
    const user = await setup();
    await user.type(screen.getByRole("searchbox", { name: "Search memories" }), "zod");
    await waitFor(() => expect([...engine.last.highlightIds!].sort()).toEqual(["n2", "n3"]));
    expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]);
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(engine.last.focus!.id).toBe("n2"); // by title: "Adopt Zod" before "Zod schemas notes"
    const seq = engine.last.focus!.seq;

    await user.type(screen.getByRole("searchbox", { name: "Search memories" }), "{Enter}");
    await waitFor(() => expect(engine.last.focus!.id).toBe("n3"));
    expect(engine.last.focus!.seq).toBeGreaterThan(seq);
    expect(screen.getByText("2 / 2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Next match" }));
    await waitFor(() => expect(engine.last.focus!.id).toBe("n2"));
  });

  it("says No matches and Clear empties the highlight", async () => {
    const user = await setup();
    await user.type(screen.getByRole("searchbox", { name: "Search memories" }), "zzz");
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(engine.last.highlightIds ?? null).toBeNull());
  });
});

describe("pinned preferences strip (M32)", () => {
  it("lists strip nodes; hovering a chip highlights its linked canvas nodes, leaving clears", async () => {
    const user = await setup();
    const chip = screen.getByRole("button", { name: "Prefer tabs" });
    await user.hover(chip);
    await waitFor(() => expect([...engine.last.highlightIds!]).toEqual(["n3"]));
    await user.unhover(chip);
    await waitFor(() => expect(engine.last.highlightIds ?? null).toBeNull());
  });

  it("opens the memory from a chip", async () => {
    const user = await setup();
    await user.click(screen.getByRole("button", { name: "Prefer tabs" }));
    expect(intents.openMemory).toHaveBeenCalledWith("n5");
  });
});

describe("interaction (M38)", () => {
  it("a node click only asks to open the memory; the selection follows the open memory and ends with the sheet", async () => {
    const user = userEvent.setup();
    const view = show({ rootId: "n3" });
    await waitForEngine();
    await user.click(screen.getByRole("button", { name: "node Adopt Zod" }));
    expect(intents.openMemory).toHaveBeenCalledWith("n2");
    expect(engine.last.selectedId).toBe("n3");
    const again = (openId: string | null) => (
      <MemoriesV2Context.Provider value={context}>
        <MemoryGraph rootId="n3" openId={openId} mobile={false} />
      </MemoriesV2Context.Provider>
    );
    view.rerender(again("n2"));
    await waitFor(() => expect(engine.last.selectedId).toBe("n2"));
    view.rerender(again(null));
    await waitFor(() => expect(engine.last.selectedId).toBe("n3"));
  });

  it("no selection stays once the sheet closes without a root", async () => {
    const view = show({ openId: "n2" });
    await waitForEngine();
    await waitFor(() => expect(engine.last.selectedId).toBe("n2"));
    view.rerender(
      <MemoriesV2Context.Provider value={context}>
        <MemoryGraph rootId={undefined} openId={null} mobile={false} />
      </MemoriesV2Context.Provider>,
    );
    await waitFor(() => expect(engine.last.selectedId).toBeUndefined());
  });

  it("hovering a node shows its card, leaving hides it", async () => {
    const user = await setup();
    await user.hover(screen.getByRole("button", { name: "node Use Postgres" }));
    const card = await screen.findByRole("status", { name: "Hovered memory" });
    expect(within(card).getByText("Use Postgres")).toBeInTheDocument();
    expect(within(card).getByText(/3 links/)).toBeInTheDocument();
    await user.unhover(screen.getByRole("button", { name: "node Use Postgres" }));
    await waitFor(() => expect(screen.queryByRole("status", { name: "Hovered memory" })).not.toBeInTheDocument());
  });

  it("the legend names the relation types and personal (filled) versus team (hollow)", async () => {
    await setup();
    const legend = screen.getByRole("group", { name: "Legend" });
    ["similar", "extends", "caused_by", "supersedes", "contradicts", "depends_on", "personal", "team"].forEach((name) =>
      expect(within(legend).getByText(name)).toBeInTheDocument(),
    );
  });
});

describe("?root= (M25)", () => {
  it("selects and focuses the root node", async () => {
    await setup({ rootId: "n3" });
    await waitFor(() => expect(engine.last.selectedId).toBe("n3"));
    expect(engine.last.focus!.id).toBe("n3");
  });

  it("a pinned root highlights its linked canvas memories", async () => {
    await setup({ rootId: "n5" });
    await waitFor(() => expect([...engine.last.highlightIds!]).toEqual(["n3"]));
  });

  it("follows a new root", async () => {
    const view = show({ rootId: "n3" });
    await waitForEngine();
    await waitFor(() => expect(engine.last.selectedId).toBe("n3"));
    view.rerender(
      <MemoriesV2Context.Provider value={context}>
        <MemoryGraph rootId="n1" openId={null} mobile={false} />
      </MemoriesV2Context.Provider>,
    );
    await waitFor(() => expect(engine.last.selectedId).toBe("n1"));
    expect(engine.last.focus!.id).toBe("n1");
  });
});

describe("List view (M30, M33)", () => {
  it("reuses MemoriesList with the filtered memories, strip nodes included", async () => {
    const user = await setup();
    await user.click(screen.getByRole("tab", { name: "List view" }));
    const list = await screen.findByRole("region", { name: "Memories list" });
    expect(await within(list).findByText("Prefer tabs")).toBeInTheDocument();
    expect(within(list).getByText("Use Postgres")).toBeInTheDocument();
    expect(screen.queryByTestId("engine")).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Team" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Memories list" })).queryByText("Use Postgres")).not.toBeInTheDocument());
    expect(within(screen.getByRole("region", { name: "Memories list" })).getByText("Adopt Zod")).toBeInTheDocument();
  });

  it("the list view filters by the search text and ignores link density", async () => {
    const user = await setup();
    await user.click(screen.getByRole("tab", { name: "List view" }));
    await screen.findByRole("region", { name: "Memories list" });
    await user.type(screen.getByPlaceholderText("search in memories..."), "outage");
    const list = screen.getByRole("region", { name: "Memories list" });
    await waitFor(() => expect(within(list).queryByText("Use Postgres")).not.toBeInTheDocument());
    expect(within(list).getByText("Outage Friday")).toBeInTheDocument();
  });

  it("opens a memory from a row", async () => {
    const user = await setup();
    await user.click(screen.getByRole("tab", { name: "List view" }));
    await user.click(await screen.findByRole("button", { name: /^Adopt Zod/ }));
    expect(intents.openMemory).toHaveBeenCalledWith("n2");
  });
});

describe("empty states (M35)", () => {
  it("no data: no reset offered", async () => {
    graphV2Svc.getFullGraph.mockResolvedValue(graph([], []));
    show();
    expect(await screen.findByText("No memories yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset filters" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("engine")).not.toBeInTheDocument();
  });

  it("filtered: names the reason and Reset filters restores the defaults", async () => {
    const user = await setup();
    await user.click(screen.getByRole("tab", { name: "Team" }));
    await user.click(screen.getByRole("button", { name: "decisions 2" }));
    await user.click(screen.getByRole("button", { name: "incidents 1" }));
    expect(await screen.findByText("No memories match the current filters")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitForEngine();
    await waitFor(() => expect(nodeIds()).toEqual(["n1", "n2", "n3", "n4"]));
  });

  it("pinned-only: only preferences are left, the strip stays", async () => {
    graphV2Svc.getFullGraph.mockResolvedValue(graph([n5], []));
    show();
    expect(await screen.findByText("Only preferences match")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Prefer tabs" })).toBeInTheDocument();
  });
});

describe("load states (M39, ME6)", () => {
  it("shows the loading status first", async () => {
    graphV2Svc.getFullGraph.mockReturnValue(new Promise(() => {}));
    show();
    expect(await screen.findByRole("status", { name: "Loading memories" })).toBeInTheDocument();
  });

  it("shows the server message in an ErrorState and Retry loads again", async () => {
    graphV2Svc.getFullGraph.mockRejectedValueOnce(coded(403, "memories.graph_forbidden", "Graph store is unavailable"));
    const user = userEvent.setup();
    show();
    expect(await screen.findByText(/Graph store is unavailable/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitForEngine();
    expect(graphV2Svc.getFullGraph).toHaveBeenCalledTimes(2);
  });

  it("mobile keeps the controls behind a Filters button and the graph full height", async () => {
    viewport.desktop = false;
    const user = userEvent.setup();
    show({ mobile: true });
    await waitForEngine();
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tab", { name: "Team" })).not.toBeInTheDocument();
    await act(async () => {
      await user.click(toggle);
    });
    expect(screen.getByRole("tab", { name: "Team" })).toBeInTheDocument();
  });
});
