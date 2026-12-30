import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { AxiosError } from "axios";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { queryKeys } from "@/lib/query-keys";
import { createTestQueryClient } from "@/test/query-client";

// Memory mutation wrapper (ALY-75.2). Real v1 hooks over a mocked service.
const svc = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), delete: vi.fn(), list: vi.fn(), getById: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

import { useMemoryMutations } from "../use-memory-mutations";
// ALY-156 AC-09: the real graph v2 hook (keyed by the selected team) over a mocked graph service.
const graphSvc = vi.hoisted(() => ({ getFullGraph: vi.fn(), getMemoryContent: vi.fn() }));
vi.mock("@/services/memory-graph-v2.service", () => ({ memoryGraphV2Service: graphSvc }));
import { useMemoryGraphV2 } from "@/hooks/use-memory-graph-v2";
import { teamScopeStore } from "@/lib/team-scope-store";

const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code, message } } },
  });

const memory = { id: "m1", title: "T", content: "c", tags: [], importance: "medium", status: "active", accessCount: 0, createdAt: "", updatedAt: "" };

function setup() {
  const client = createTestQueryClient();
  const graph = vi.fn().mockResolvedValue({ nodes: [], edges: [] });
  const content = vi.fn().mockResolvedValue({ content: "x" });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(
    () => {
      useQuery({ queryKey: queryKeys.memoriesV2.graph(), queryFn: graph });
      useQuery({ queryKey: queryKeys.memoriesV2.content("m1"), queryFn: content });
      return useMemoryMutations();
    },
    { wrapper },
  );
  return { ...hook, graph, content, client };
}

beforeEach(() => {
  vi.clearAllMocks();
  svc.create.mockResolvedValue(memory);
  svc.update.mockResolvedValue(memory);
  svc.delete.mockResolvedValue(undefined);
  svc.list.mockResolvedValue([]);
});

describe("useMemoryMutations", () => {
  it("create resolves with the memory and refetches the graph (M4)", async () => {
    const { result, graph } = setup();
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(1));
    let saved;
    await act(async () => {
      saved = await result.current.create({ title: "T", content: "c", tags: ["a"] });
    });
    expect(saved).toEqual(memory);
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(2));
  });

  it("update refetches the graph and the memory content", async () => {
    const { result, graph, content } = setup();
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(content).toHaveBeenCalledTimes(1));
    await act(async () => {
      await result.current.update("m1", { title: "New" });
    });
    expect(svc.update).toHaveBeenCalledWith("m1", { title: "New" });
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(content).toHaveBeenCalledTimes(2));
  });

  it("update passes the cached memory importance as current, so only a real change can send priority_score (QA-018)", async () => {
    const { result, client } = setup();
    client.setQueryData(queryKeys.memories.detail("m1"), memory);
    await act(async () => {
      await result.current.update("m1", { importance: "high" });
    });
    expect(svc.update).toHaveBeenCalledWith("m1", { importance: "high" }, undefined, "medium");
  });

  it("update without a cached memory sends no current (the service then never sends priority_score)", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.update("m1", { importance: "high" });
    });
    expect(svc.update).toHaveBeenCalledWith("m1", { importance: "high" });
  });

  it("remove refetches the graph (M10)", async () => {
    const { result, graph } = setup();
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(1));
    await act(async () => {
      await result.current.remove("m1");
    });
    expect(svc.delete).toHaveBeenCalledWith("m1");
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(2));
  });

  it("a failed create toasts the server message, rejects and does not refetch the graph (ME8)", async () => {
    svc.create.mockRejectedValue(coded(422, "memories.too_long", "Title is too long for a memory"));
    const { result, graph } = setup();
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(1));
    await act(async () => {
      await expect(result.current.create({ title: "T", content: "c" })).rejects.toBeDefined();
    });
    expect(JSON.stringify(toasts.error.mock.calls)).toContain("Title is too long for a memory");
    expect(graph).toHaveBeenCalledTimes(1);
  });

  it("a failed update toasts the server message (ME9) and a conflict is not generic (ME11)", async () => {
    svc.update.mockRejectedValue(coded(422, "memories.invalid", "Importance is not valid"));
    const { result } = setup();
    await act(async () => {
      await expect(result.current.update("m1", { importance: "high" })).rejects.toBeDefined();
    });
    expect(JSON.stringify(toasts.error.mock.calls)).toContain("Importance is not valid");

    toasts.error.mockClear();
    svc.update.mockRejectedValue(coded(409, "memories.conflict", "Memory changed on the server, reload it"));
    await act(async () => {
      await expect(result.current.update("m1", { title: "x" })).rejects.toBeDefined();
    });
    expect(JSON.stringify(toasts.error.mock.calls)).toContain("Memory changed on the server, reload it");
  });

  it("update passes ifMatch through to the service as the If-Match value (ALY-135.3, AC-03, D-04)", async () => {
    const { result } = setup();
    const iso = "2026-10-19T12:34:56.789Z";
    await act(async () => {
      await result.current.update("m1", { content: "x" }, { current: "medium", ifMatch: iso, quiet: true });
    });
    expect(svc.update.mock.calls).toEqual([["m1", { content: "x" }, iso, "medium"]]);
  });

  it("update passes the explicit current importance (D-31), which wins over the cache", async () => {
    const { result, client } = setup();
    client.setQueryData(queryKeys.memories.detail("m1"), { ...memory, importance: "low" });
    await act(async () => {
      await result.current.update("m1", { importance: "high" }, { current: "medium" });
    });
    expect(svc.update).toHaveBeenCalledWith("m1", { importance: "high" }, undefined, "medium");
  });

  it("quiet failures reject without toasting (ALY-127.7); the default still toasts", async () => {
    svc.update.mockRejectedValue(coded(404, "memories.not_found", "Gone"));
    svc.create.mockRejectedValue(coded(400, "x", "Bad"));
    svc.delete.mockRejectedValue(coded(403, "x", "Nope"));
    const { result } = setup();
    await act(async () => {
      await expect(result.current.update("m1", { title: "a" }, { quiet: true })).rejects.toBeDefined();
      await expect(result.current.create({ title: "a", content: "b", tags: ["c"] }, { quiet: true })).rejects.toBeDefined();
      await expect(result.current.remove("m1", { quiet: true })).rejects.toBeDefined();
    });
    expect(toasts.error).not.toHaveBeenCalled();
    await act(async () => {
      await expect(result.current.update("m1", { title: "a" })).rejects.toBeDefined();
    });
    expect(toasts.error).toHaveBeenCalledTimes(1);
  });

  it("a failed delete toasts the server message and rejects (ME10)", async () => {
    svc.delete.mockRejectedValue(coded(403, "memories.forbidden", "You cannot delete this memory"));
    const { result } = setup();
    await act(async () => {
      await expect(result.current.remove("m1")).rejects.toBeDefined();
    });
    expect(JSON.stringify(toasts.error.mock.calls)).toContain("You cannot delete this memory");
  });
});

// QA-022 (1) / ALY-118.1: the graph v2 is pruned before the DELETE resolves; real client and graph shape.
describe("useMemoryMutations remove prunes the graph v2 optimistically (ALY-118.1)", () => {
  const node = (id: string) => ({ id, title: id, sector: "semantic", scope: "team", importance: 1, accessCount: 0, pinned: false, createdAt: "", neighborCount: 0 });
  const edge = (source: string, target: string) => ({ source, target, type: "similar", strength: 1, invalidatedAt: null });
  const makeGraph = () => ({
    nodes: [node("m1"), node("m2"), node("m3")],
    edges: [edge("m1", "m2"), edge("m2", "m3"), edge("m3", "m1"), edge("m2", "m3x")],
    stats: { totalNodes: 3, totalEdges: 4 },
  });
  const deferred = () => {
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  type G = ReturnType<typeof makeGraph>;

  function setupGraph(fetcher?: () => Promise<G>) {
    const client = createTestQueryClient();
    const graph = vi.fn(fetcher ?? (() => Promise.resolve(makeGraph())));
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const hook = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.memoriesV2.graph(), queryFn: graph });
        return useMemoryMutations();
      },
      { wrapper },
    );
    const read = () => client.getQueryData<G>(queryKeys.memoriesV2.graph());
    return { ...hook, graph, client, read };
  }

  it("removes the node and every edge touching it before the DELETE resolves", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    const { result, read, graph } = setupGraph();
    await waitFor(() => expect(read()).toBeDefined());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes.map((n) => n.id)).toEqual(["m2", "m3"]));
    expect(read()!.edges).toEqual([edge("m2", "m3"), edge("m2", "m3x")]);
    expect(svc.delete).toHaveBeenCalledWith("m1");
    await act(async () => {
      d.resolve();
      await pending;
    });
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(2));
  });

  it("a rejected delete restores the graph to its snapshot and toasts the server message once", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    const { result, read } = setupGraph();
    await waitFor(() => expect(read()).toBeDefined());
    const before = structuredClone(read());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes).toHaveLength(2));
    await act(async () => {
      d.reject(coded(403, "memories.forbidden", "You cannot delete this memory"));
      await expect(pending).rejects.toBeDefined();
    });
    expect(read()).toEqual(before);
    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(toasts.error.mock.calls)).toContain("You cannot delete this memory");
  });

  it("an in-flight graph fetch (SSE invalidation) is cancelled and cannot resurrect the node", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    let calls = 0;
    const stale = deferred();
    const { result, read, client } = setupGraph(() => {
      calls += 1;
      return calls === 1 ? Promise.resolve(makeGraph()) : stale.promise.then(() => makeGraph());
    });
    await waitFor(() => expect(read()).toBeDefined());
    void client.invalidateQueries({ queryKey: queryKeys.memoriesV2.all });
    await waitFor(() => expect(calls).toBe(2));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes.map((n) => n.id)).toEqual(["m2", "m3"]));
    stale.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(read()!.nodes.map((n) => n.id)).toEqual(["m2", "m3"]);
    d.resolve();
    await act(async () => {
      await pending;
    });
  });

  it("overlapping deletes roll back only their own node and edges", async () => {
    const a = deferred();
    const b = deferred();
    svc.delete.mockImplementation((id: string) => (id === "m1" ? a.promise : b.promise));
    // Settle refetches would return the (stale) full graph; keep them pending to assert the rollback itself.
    let fetches = 0;
    const { result, read } = setupGraph(() => (++fetches === 1 ? Promise.resolve(makeGraph()) : new Promise<G>(() => {})));
    await waitFor(() => expect(read()).toBeDefined());
    let pa!: Promise<void>;
    let pb!: Promise<void>;
    act(() => {
      pa = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes).toHaveLength(2));
    act(() => {
      pb = result.current.remove("m2");
    });
    await waitFor(() => expect(read()!.nodes.map((n) => n.id)).toEqual(["m3"]));
    await act(async () => {
      a.reject(coded(500, "memories.failed", "Could not delete"));
      await expect(pa).rejects.toBeDefined();
    });
    // m1 is back, m2 stays pruned; the m1-m2 edge is not restored (m2 is gone), m3-m1 is.
    expect(read()!.nodes.map((n) => n.id).sort()).toEqual(["m1", "m3"]);
    expect(read()!.edges).toEqual([edge("m3", "m1")]);
    await act(async () => {
      b.resolve();
      await pb;
    });
    expect(read()!.nodes.map((n) => n.id).sort()).toEqual(["m1", "m3"]);
  });

  it("writes nothing on failure when the graph cache was cleared meanwhile (team switch)", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    const { result, read, client } = setupGraph();
    await waitFor(() => expect(read()).toBeDefined());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes).toHaveLength(2));
    client.removeQueries({ queryKey: queryKeys.memoriesV2.graph() });
    await act(async () => {
      d.reject(coded(500, "memories.failed", "Could not delete"));
      await expect(pending).rejects.toBeDefined();
    });
    expect(read()).toBeUndefined();
  });

  it("a refetch that starts after the patch (server still has the node) does not bring it back until the DELETE settles; a rejection restores it", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    const { result, read, client, graph } = setupGraph();
    await waitFor(() => expect(read()).toBeDefined());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes).toHaveLength(2));
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.memoriesV2.all });
    });
    expect(graph).toHaveBeenCalledTimes(2);
    expect(read()!.nodes.map((n) => n.id)).toEqual(["m2", "m3"]);
    expect(read()!.edges).toEqual([edge("m2", "m3"), edge("m2", "m3x")]);
    await act(async () => {
      d.reject(coded(500, "memories.failed", "Could not delete"));
      await expect(pending).rejects.toBeDefined();
    });
    await waitFor(() => expect(read()!.nodes.map((n) => n.id)).toEqual(["m1", "m2", "m3"]));
  });

  it("a failed delete invalidates the graph; a successful one drops the memory content query", async () => {
    svc.delete.mockRejectedValueOnce(coded(500, "memories.failed", "Could not delete"));
    const { result, graph, client } = setupGraph();
    await waitFor(() => expect(graph).toHaveBeenCalledTimes(1));
    await act(async () => {
      await expect(result.current.remove("m1")).rejects.toBeDefined();
    });
    await waitFor(() => expect(graph.mock.calls.length).toBeGreaterThan(1));
    client.setQueryData(queryKeys.memoriesV2.content("m1"), { content: "x" });
    await act(async () => {
      await result.current.remove("m1");
    });
    expect(client.getQueryData(queryKeys.memoriesV2.content("m1"))).toBeUndefined();
  });
});

describe("useMemoryMutations refreshes the lens (ALY-128.2)", () => {
  function setupLens() {
    const client = createTestQueryClient();
    const lens = vi.fn().mockResolvedValue({ rootMemoryId: "m2", nodes: [], edges: [], stats: { totalNodes: 0, totalEdges: 0, maxDepthReached: 1 } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const hook = renderHook(
      () => {
        // A lens open on another memory: a create, edit or delete may add or remove one of its nodes.
        useQuery({ queryKey: queryKeys.memories.lens("team-1", "m2", 1), queryFn: lens });
        return useMemoryMutations();
      },
      { wrapper },
    );
    return { ...hook, lens };
  }

  it.each([
    ["create", (m: ReturnType<typeof useMemoryMutations>) => m.create({ title: "T", content: "c", tags: ["a"] })],
    ["update", (m: ReturnType<typeof useMemoryMutations>) => m.update("m1", { title: "New" })],
    ["remove", (m: ReturnType<typeof useMemoryMutations>) => m.remove("m1")],
  ])("%s refetches every cached lens", async (_name, run) => {
    const { result, lens } = setupLens();
    await waitFor(() => expect(lens).toHaveBeenCalledTimes(1));
    await act(async () => {
      await run(result.current);
    });
    await waitFor(() => expect(lens).toHaveBeenCalledTimes(2));
  });

  it("remove refetches the other lenses but not the deleted memory's own (no 404 flash)", async () => {
    const client = createTestQueryClient();
    const own = vi.fn().mockResolvedValue({ rootMemoryId: "m1", nodes: [], edges: [], stats: { totalNodes: 0, totalEdges: 0, maxDepthReached: 1 } });
    const other = vi.fn().mockResolvedValue({ rootMemoryId: "m2", nodes: [], edges: [], stats: { totalNodes: 0, totalEdges: 0, maxDepthReached: 1 } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(
      () => {
        useQuery({ queryKey: queryKeys.memories.lens("team-1", "m1", 1), queryFn: own });
        useQuery({ queryKey: queryKeys.memories.lens("team-1", "m2", 1), queryFn: other });
        return useMemoryMutations();
      },
      { wrapper },
    );
    await waitFor(() => expect(own).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(other).toHaveBeenCalledTimes(1));
    await act(async () => {
      await result.current.remove("m1");
    });
    await waitFor(() => expect(other).toHaveBeenCalledTimes(2));
    expect(own).toHaveBeenCalledTimes(1);
  });

  it("a failed mutation leaves the lens alone", async () => {
    svc.update.mockRejectedValue(coded(422, "memories.invalid", "Title is required"));
    const { result, lens } = setupLens();
    await waitFor(() => expect(lens).toHaveBeenCalledTimes(1));
    await act(async () => {
      await expect(result.current.update("m1", { title: "" }, { quiet: true })).rejects.toBeDefined();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lens).toHaveBeenCalledTimes(1);
  });
});

// ALY-156 AC-09: with a team selected the graph v2 lives under graph(team); the optimistic prune, the re-prune of a graph
// landing while the DELETE is in flight and the failure refetch all land in that key, never under the unscoped one.
describe("useMemoryMutations edits the selected team's graph v2 (ALY-156 AC-09)", () => {
  const node = (id: string) => ({ id, title: id, sector: "knowledge", scope: "team", importance: 1, accessCount: 0, pinned: false, createdAt: "", neighborCount: 0 });
  const edge = (source: string, target: string) => ({ source, target, type: "similar", strength: 1, invalidatedAt: null });
  const makeGraph = () => ({
    nodes: [node("m1"), node("m2"), node("m3")],
    edges: [edge("m1", "m2"), edge("m2", "m3")],
    stats: { totalNodes: 3, totalEdges: 2 },
  });
  type G = ReturnType<typeof makeGraph>;
  const deferred = () => {
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  function setupTeam() {
    teamScopeStore.setReady("team-a", true);
    graphSvc.getFullGraph.mockImplementation(() => Promise.resolve(makeGraph()));
    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const hook = renderHook(
      () => {
        useMemoryGraphV2();
        return useMemoryMutations();
      },
      { wrapper },
    );
    const read = () => client.getQueryData<G>(queryKeys.memoriesV2.graph("team-a"));
    return { ...hook, client, read };
  }

  it("remove prunes the team's graph before the DELETE resolves and writes nothing under the unscoped key", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    const { result, read, client } = setupTeam();
    await waitFor(() => expect(read()).toBeDefined());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes.map((n) => n.id)).toEqual(["m2", "m3"]));
    expect(read()!.edges).toEqual([edge("m2", "m3")]);
    expect(client.getQueryData(queryKeys.memoriesV2.graph())).toBeUndefined();
    await act(async () => {
      d.resolve();
      await pending;
    });
    await waitFor(() => expect(graphSvc.getFullGraph).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(queryKeys.memoriesV2.graph())).toBeUndefined();
  });

  it("a team graph landing while the DELETE is in flight is pruned again; a rejection restores the node", async () => {
    const d = deferred();
    svc.delete.mockReturnValue(d.promise);
    const { result, read, client } = setupTeam();
    await waitFor(() => expect(read()).toBeDefined());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.remove("m1");
    });
    await waitFor(() => expect(read()!.nodes).toHaveLength(2));
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.memoriesV2.all });
    });
    expect(graphSvc.getFullGraph).toHaveBeenCalledTimes(2);
    expect(read()!.nodes.map((n) => n.id)).toEqual(["m2", "m3"]);
    await act(async () => {
      d.reject(coded(500, "memories.failed", "Could not delete"));
      await expect(pending).rejects.toBeDefined();
    });
    await waitFor(() => expect(read()!.nodes.map((n) => n.id)).toEqual(["m1", "m2", "m3"]));
    expect(client.getQueryData(queryKeys.memoriesV2.graph())).toBeUndefined();
  });

  it("a failed delete refetches the selected team's graph, not another team's", async () => {
    svc.delete.mockRejectedValueOnce(coded(500, "memories.failed", "Could not delete"));
    teamScopeStore.setReady("team-a", true);
    graphSvc.getFullGraph.mockImplementation(() => Promise.resolve(makeGraph()));
    const other = vi.fn().mockResolvedValue({ nodes: [node("b1")], edges: [], stats: { totalNodes: 1, totalEdges: 0 } });
    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(
      () => {
        useMemoryGraphV2();
        useQuery({ queryKey: queryKeys.memoriesV2.graph("team-b"), queryFn: other });
        return useMemoryMutations();
      },
      { wrapper },
    );
    await waitFor(() => expect(graphSvc.getFullGraph).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(other).toHaveBeenCalledTimes(1));
    await act(async () => {
      await expect(result.current.remove("m1")).rejects.toBeDefined();
    });
    await waitFor(() => expect(graphSvc.getFullGraph).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(other).toHaveBeenCalledTimes(1);
  });
});
