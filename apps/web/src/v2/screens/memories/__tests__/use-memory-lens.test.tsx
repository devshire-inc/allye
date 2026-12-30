import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { queryKeys } from "@/lib/query-keys";
import { mockApiError } from "@/test/mocks/api";
import { createTestQueryClient } from "@/test/query-client";
import type { GraphResponse, MemoryEdge, MemoryNode } from "@/types/graph.types";

// Lens data hook (ALY-128.1; BR-01, BR-06, AC-02, AC-03, AC-04, D-33, D-34, D-37). Real TanStack Query over a mocked
// graph service: request shape and clamping, team-keyed cache, keep-previous, cancel on close, no late response,
// the ForceGraphData mapping, the NEIGHBOURS list, plain-text titles and the error kinds.
const svc = vi.hoisted(() => ({ getGraph: vi.fn(), getRelations: vi.fn() }));
vi.mock("@/services/memory-graph.service", () => ({ memoryGraphService: svc }));

import { LENS_LIMIT, useMemoryLens, type MemoryLensInput } from "../use-memory-lens";

const TEAM = "team-1";

function node(id: string, over: Partial<MemoryNode> = {}): MemoryNode {
  return {
    id,
    title: `Title ${id}`,
    tags: [],
    priorityScore: 0.5,
    createdAt: "2026-01-01T00:00:00Z",
    invalidatedAt: null,
    depth: 1,
    ...over,
  };
}

function edge(id: string, sourceId: string, targetId: string, over: Partial<MemoryEdge> = {}): MemoryEdge {
  return {
    id,
    sourceId,
    targetId,
    relationType: "similar",
    strength: 0.5,
    createdBy: "system:embedding",
    createdAt: "2026-01-01T00:00:00Z",
    invalidatedAt: null,
    ...over,
  };
}

function graph(rootMemoryId: string, nodes: MemoryNode[], edges: MemoryEdge[] = [], totalNodes?: number): GraphResponse {
  return {
    rootMemoryId,
    nodes,
    edges,
    stats: { totalNodes: totalNodes ?? nodes.length, totalEdges: edges.length, maxDepthReached: 1 },
  };
}

const ROOT_GRAPH = graph(
  "root",
  [
    node("root", { depth: 0, sector: "decisions", title: "Root" }),
    node("a", { sector: "knowledge", priorityScore: 0.2 }),
    node("b", { priorityScore: 0.9 }),
  ],
  [edge("e1", "root", "a", { relationType: "extends", strength: 0.8 }), edge("e2", "b", "root")],
);

interface Deferred {
  resolve: (value: GraphResponse) => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal;
}

/** getGraph calls that stay pending until the test settles them (the abort signal is recorded, not obeyed). */
function deferredCalls(): Deferred[] {
  const calls: Deferred[] = [];
  svc.getGraph.mockImplementation(
    (_id: string, _filters: unknown, options: { signal: AbortSignal }) =>
      new Promise<GraphResponse>((resolve, reject) => calls.push({ resolve, reject, signal: options.signal })),
  );
  return calls;
}

function setup(initial: MemoryLensInput, client: QueryClient = createTestQueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook((props: MemoryLensInput) => useMemoryLens(props), { wrapper, initialProps: initial });
  return { ...hook, client };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem("allye_current_team_id", TEAM);
  svc.getGraph.mockResolvedValue(ROOT_GRAPH);
});

afterEach(() => {
  localStorage.removeItem("allye_current_team_id");
});

describe("useMemoryLens request (AC-02, D-33, D-34)", () => {
  it("requests the bounded graph of the memory: depth 1, limit 40, no invalidated, with an abort signal", async () => {
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(LENS_LIMIT).toBe(40);
    expect(svc.getGraph).toHaveBeenCalledTimes(1);
    const [id, filters, options] = svc.getGraph.mock.calls[0];
    expect(id).toBe("root");
    expect(filters).toEqual({ depth: 1, limit: 40, relationTypes: [], includeInvalidated: false, minStrength: 0 });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("keys the cache by team, id and depth under ['memories', 'lens']", async () => {
    const { result, client } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(client.getQueryData(queryKeys.memories.lens(TEAM, "root", 1))).toEqual(ROOT_GRAPH);
    expect(client.getQueryData(queryKeys.memories.lens("team-2", "root", 1))).toBeUndefined();
  });

  it.each([
    [2, 2],
    [3, 2],
    [0, 1],
    [Number.NaN, 1],
    [undefined, 1],
  ])("clamps depth %s to %s in the request and the key", async (depth, expected) => {
    const { result, client } = setup({ memoryId: "root", depth, enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(svc.getGraph.mock.calls[0][1]).toMatchObject({ depth: expected, limit: 40 });
    expect(client.getQueryData(queryKeys.memories.lens(TEAM, "root", expected))).toBeDefined();
  });

  it("does not request while closed or without a memory", async () => {
    const closed = setup({ memoryId: "root", enabled: false });
    const none = setup({ memoryId: undefined, enabled: true });
    await new Promise((r) => setTimeout(r, 20));

    expect(svc.getGraph).not.toHaveBeenCalled();
    expect(closed.result.current.graph).toBeNull();
    expect(none.result.current.graph).toBeNull();
    expect(closed.result.current.isLoading).toBe(false);
  });

  it("aborts the request when the lens closes while it is in flight", async () => {
    const calls = deferredCalls();
    const { rerender } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].signal.aborted).toBe(false);

    rerender({ memoryId: "root", enabled: false });

    await waitFor(() => expect(calls[0].signal.aborted).toBe(true));
  });

  it("keeps the previous memory's data while the next one loads, then shows only the next one", async () => {
    const calls = deferredCalls();
    const { result, rerender } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => calls[0].resolve(ROOT_GRAPH));
    await waitFor(() => expect(result.current.rootId).toBe("root"));

    rerender({ memoryId: "other", enabled: true });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.rootId).toBe("root");
    expect(result.current.graph?.nodes.map((n) => n.id)).toEqual(["root", "a", "b"]);

    act(() => calls[1].resolve(graph("other", [node("other", { depth: 0 })])));
    await waitFor(() => expect(result.current.rootId).toBe("other"));
    expect(result.current.isPlaceholderData).toBe(false);
  });

  it("never renders a late response of a memory that is no longer selected", async () => {
    const calls = deferredCalls();
    const { result, rerender } = setup({ memoryId: "first", enabled: true });
    await waitFor(() => expect(calls).toHaveLength(1));

    rerender({ memoryId: "second", enabled: true });
    await waitFor(() => expect(calls).toHaveLength(2));
    // The first request lost its observer: TanStack aborts it because the signal was consumed.
    await waitFor(() => expect(calls[0].signal.aborted).toBe(true));

    act(() => calls[1].resolve(graph("second", [node("second", { depth: 0 })])));
    await waitFor(() => expect(result.current.rootId).toBe("second"));
    act(() => calls[0].resolve(graph("first", [node("first", { depth: 0 }), node("late")])));
    await new Promise((r) => setTimeout(r, 20));

    expect(result.current.rootId).toBe("second");
    expect(result.current.graph?.nodes.map((n) => n.id)).toEqual(["second"]);
  });
});

describe("useMemoryLens graph mapping (AC-03, BR-06)", () => {
  it("colours nodes by sector (neutral without one or with an unknown one) and highlights the root", async () => {
    svc.getGraph.mockResolvedValue(
      graph("root", [
        node("root", { depth: 0, sector: "decisions" }),
        node("a", { sector: "knowledge" }),
        node("b"),
        node("c", { sector: "toString" }),
      ]),
    );
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    const tones = Object.fromEntries(result.current.graph!.nodes.map((n) => [n.id, n.tone]));
    expect(tones).toEqual({ root: "accent", a: "blue", b: "neutral", c: "neutral" });
    expect(result.current.graph!.selectedId).toBe("root");
    expect(result.current.rootId).toBe("root");
  });

  it("maps edges between returned nodes to styled links and counts memories and relations", async () => {
    svc.getGraph.mockResolvedValue(
      graph(
        "root",
        [node("root", { depth: 0 }), node("a"), node("b")],
        [
          edge("e1", "root", "a", { relationType: "caused_by" }),
          edge("e2", "root", "b"),
          edge("e3", "root", "missing"),
        ],
      ),
    );
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.graph!.links).toEqual([
      { source: "root", target: "a", tone: "red", dashed: true },
      { source: "root", target: "b" },
    ]);
    expect(result.current.counts).toEqual({ memories: 3, relations: 2 });
    expect(result.current.countsLabel).toBe("3 memories · 2 relations");
  });

  it("uses singular counts for one memory and one relation", async () => {
    svc.getGraph.mockResolvedValue(graph("root", [node("root", { depth: 0 })]));
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.countsLabel).toBe("1 memory · 0 relations");
  });

  it("flags truncated when 40 nodes come back and reports a larger API total", async () => {
    const nodes = [node("root", { depth: 0 }), ...Array.from({ length: 39 }, (_, i) => node(`n${i}`))];
    svc.getGraph.mockResolvedValue(graph("root", nodes, [], 57));
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.truncated).toBe(true);
    expect(result.current.total).toBe(57);
  });

  it("is not truncated below 40 nodes and has no total when the API total adds nothing", async () => {
    const nodes = [node("root", { depth: 0 }), ...Array.from({ length: 38 }, (_, i) => node(`n${i}`))];
    svc.getGraph.mockResolvedValue(graph("root", nodes));
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.truncated).toBe(false);
    expect(result.current.total).toBeUndefined();
  });

  it("produces plain-text labels: control characters stripped, markup kept as literal text, empty is Untitled", async () => {
    svc.getGraph.mockResolvedValue(
      graph("root", [
        node("root", { depth: 0, title: "Ro\u0000ot\u202e\nline" }),
        node("x", { title: "<img src=x onerror=alert(1)>" }),
        node("y", { title: "[x](javascript:alert(1))" }),
        node("z", { title: null }),
        node("w", { title: " \u0007 " }),
      ]),
    );
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    // Each run of C0 controls or line breaks becomes one space (as cleanUserText); bidi controls are removed.
    const labels = Object.fromEntries(result.current.graph!.nodes.map((n) => [n.id, n.label]));
    expect(labels).toEqual({
      root: "Ro ot line",
      x: "<img src=x onerror=alert(1)>",
      y: "[x](javascript:alert(1))",
      z: "Untitled",
      w: "Untitled",
    });
    expect(result.current.neighbours.map((n) => n.title)).toEqual([
      "<img src=x onerror=alert(1)>",
      "[x](javascript:alert(1))",
      "Untitled",
      "Untitled",
    ]);
  });
});

describe("useMemoryLens NEIGHBOURS (AC-04, D-37)", () => {
  it("excludes the root and orders by depth ascending, then importance descending", async () => {
    svc.getGraph.mockResolvedValue(
      graph("root", [
        node("d2-high", { depth: 2, priorityScore: 0.99 }),
        node("root", { depth: 0, priorityScore: 1 }),
        node("d1-low", { depth: 1, priorityScore: 0.1 }),
        node("d1-high", { depth: 1, priorityScore: 0.8 }),
        node("d1-mid", { depth: 1, priorityScore: 0.5 }),
      ]),
    );
    const { result } = setup({ memoryId: "root", depth: 2, enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.neighbours.map((n) => n.id)).toEqual(["d1-high", "d1-mid", "d1-low", "d2-high"]);
  });

  it("gives each neighbour its sector, tone, title and the relation type of its strongest edge", async () => {
    svc.getGraph.mockResolvedValue(
      graph(
        "root",
        [
          node("root", { depth: 0 }),
          node("a", { sector: "incidents", title: "Alpha", priorityScore: 0.9 }),
          node("b", { title: "Beta", priorityScore: 0.5 }),
          node("c", { title: "Gamma", priorityScore: 0.1 }),
        ],
        [
          edge("e1", "root", "a", { relationType: "similar", strength: 0.4 }),
          edge("e2", "a", "b", { relationType: "depends_on", strength: 0.95 }),
          edge("e3", "b", "root", { relationType: "extends", strength: 0.6 }),
        ],
      ),
    );
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.neighbours).toEqual([
      { id: "a", title: "Alpha", sector: "incidents", tone: "red", depth: 1, importance: 0.9, relationType: "depends_on" },
      { id: "b", title: "Beta", sector: undefined, tone: "neutral", depth: 1, importance: 0.5, relationType: "depends_on" },
      { id: "c", title: "Gamma", sector: undefined, tone: "neutral", depth: 1, importance: 0.1, relationType: undefined },
    ]);
  });

  it("is empty when the memory has no relations", async () => {
    svc.getGraph.mockResolvedValue(graph("root", [node("root", { depth: 0 })]));
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.graph).not.toBeNull());

    expect(result.current.neighbours).toEqual([]);
  });
});

describe("useMemoryLens errors (BR-07 data side)", () => {
  function retryingClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0, gcTime: 0 } } });
  }

  it("reports a 404 as not-found without retrying", async () => {
    const failure = mockApiError(404, "Not found");
    svc.getGraph.mockRejectedValue(failure);
    const { result } = setup({ memoryId: "root", enabled: true }, retryingClient());
    await waitFor(() => expect(result.current.error).not.toBeNull());

    expect(result.current.error).toEqual({ kind: "not-found", status: 404, cause: failure });
    expect(result.current.graph).toBeNull();
    expect(svc.getGraph).toHaveBeenCalledTimes(1);
  });

  it("reports a 408 as a timeout without retrying", async () => {
    svc.getGraph.mockRejectedValue(mockApiError(408, "Request Timeout"));
    const { result } = setup({ memoryId: "root", enabled: true }, retryingClient());
    await waitFor(() => expect(result.current.error).not.toBeNull());

    expect(result.current.error).toMatchObject({ kind: "timeout", status: 408 });
    expect(svc.getGraph).toHaveBeenCalledTimes(1);
  });

  it("reports any other failure with its cause (for the server message), retries once, and refetches", async () => {
    const failure = mockApiError(500, "Boom");
    svc.getGraph.mockRejectedValue(failure);
    const { result } = setup({ memoryId: "root", enabled: true }, retryingClient());
    await waitFor(() => expect(result.current.error).not.toBeNull());

    expect(result.current.error).toEqual({ kind: "other", status: 500, cause: failure });
    expect(svc.getGraph).toHaveBeenCalledTimes(2);

    svc.getGraph.mockResolvedValue(ROOT_GRAPH);
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.graph).not.toBeNull());
    expect(result.current.error).toBeNull();
  });

  it("is loading while the first request is in flight", async () => {
    deferredCalls();
    const { result } = setup({ memoryId: "root", enabled: true });
    await waitFor(() => expect(result.current.isLoading).toBe(true));
    expect(result.current.graph).toBeNull();
    expect(result.current.error).toBeNull();
  });
});
