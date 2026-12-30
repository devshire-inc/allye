import { useQueryClient } from "@tanstack/react-query";

import { notifyError } from "@v2/ui";
import { useTeamScope } from "@/hooks/use-active-team-id";
import { useCreateMemory, useDeleteMemory, useUpdateMemory } from "@/hooks/use-memories";
import { queryKeys } from "@/lib/query-keys";
import { withActiveTeam } from "@/lib/team-scope";
import type { FullGraphV2Response } from "@/types/memory-graph-v2.types";
import type { TCreateMemoryDto, TMemory, TMemoryImportance, TUpdateMemoryDto } from "@/types/memory.types";

// Memory mutations for the v2 screens (ALY-75.2). Wraps the unchanged v1 hooks
// (which already refresh the lists, stats, recent feed, tags and the legacy graph) and adds what v1 never
// refreshed: the graph v2 and the memory content (queryKeys.memoriesV2.all) after EVERY success.
// A failure is toasted once with the server message (notifyError) and rejects with the original error, so
// callers keep their draft and must catch (the promise always settles).

// ALY-127.7: `quiet` skips the wrapper's toast for callers that show the failure themselves (the reader shows
// it inline or as its one specific toast); `current` (update) is the importance the screen DISPLAYS, passed
// explicitly (D-31) instead of read from the legacy detail cache the reader never fills.
// ALY-128.2: every success also refreshes the reader's lens graphs (queryKeys.memories.lensAll()), which the
// v1 hooks never invalidate: a created, edited or deleted memory may be a node of any cached neighbourhood. A deleted
// memory's own lens is left alone (refetching it would only flash a 404 while the reader moves to the next one).
// ALY-135.3 (AC-03, D-04): `ifMatch` (update) is the exact ISO `updatedAt` of the last response, sent as If-Match;
// a stale one rejects with ConflictError (409). Omitted, the update is sent as before.
// ALY-156 AC-09: the graph v2 is keyed by the selected team, read from the same store as useMemoryGraphV2; the prune
// stays a prefix over every cached graph, the in-flight re-prune and the failure refetch target the team's key.
export interface MemoryMutationOptions {
  quiet?: boolean;
}
export interface MemoryUpdateOptions extends MemoryMutationOptions {
  current?: TMemoryImportance;
  ifMatch?: string;
}

export interface MemoryMutations {
  create: (input: TCreateMemoryDto, options?: MemoryMutationOptions) => Promise<TMemory>;
  update: (id: string, input: TUpdateMemoryDto, options?: MemoryUpdateOptions) => Promise<TMemory>;
  remove: (id: string, options?: MemoryMutationOptions) => Promise<void>;
  isCreating: boolean;
  isUpdating: boolean;
  isDeleting: boolean;
}

type GraphKey = readonly unknown[];
type GraphNodeV2 = FullGraphV2Response["nodes"][number];
type GraphEdgeV2 = FullGraphV2Response["edges"][number];
interface PrunedGraph {
  key: GraphKey;
  nodes: Array<[number, GraphNodeV2]>;
  edges: Array<[number, GraphEdgeV2]>;
}

const isGraph = (data: unknown): data is FullGraphV2Response =>
  !!data && Array.isArray((data as FullGraphV2Response).nodes) && Array.isArray((data as FullGraphV2Response).edges);

const edgeId = (e: GraphEdgeV2) => `${e.source}|${e.target}|${e.type}`;

// Inserts removed items back at their original index, ascending, into the CURRENT list (a merge, never a
// whole-snapshot overwrite, so overlapping deletes and refetched data are kept).
function reinsert<T>(list: T[], removed: Array<[number, T]>, keep: (item: T) => boolean): T[] {
  const next = list.slice();
  for (const [index, item] of removed) if (keep(item)) next.splice(Math.min(index, next.length), 0, item);
  return next;
}

export function useMemoryMutations(): MemoryMutations {
  const queryClient = useQueryClient();
  const createMutation = useCreateMemory();
  const updateMutation = useUpdateMemory();
  const deleteMutation = useDeleteMemory();
  const graphKey = queryKeys.memoriesV2.graph(withActiveTeam({}, useTeamScope()).team_id);

  const refreshGraphV2 = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.memoriesV2.all });
  };
  // Lens keys are [...memories, 'lens', team, id, depth]: index 3 is the lens's own memory.
  const refreshLens = (deletedId?: string) => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.memories.lensAll(),
      predicate: deletedId === undefined ? undefined : (query) => query.queryKey[3] !== deletedId,
    });
  };

  // Prunes the node and its edges from every cached graph v2 (cancelQueries first, so an in-flight fetch
  // cannot overwrite the patch). Returns what it removed, per captured key, for a targeted rollback.
  const pruneGraphs = async (id: string): Promise<PrunedGraph[]> => {
    const filters = { queryKey: queryKeys.memoriesV2.graph() };
    await queryClient.cancelQueries(filters);
    const pruned: PrunedGraph[] = [];
    for (const [key, data] of queryClient.getQueriesData<FullGraphV2Response>(filters)) {
      if (!isGraph(data)) continue;
      const nodes: PrunedGraph["nodes"] = [];
      const edges: PrunedGraph["edges"] = [];
      data.nodes.forEach((n, i) => n.id === id && nodes.push([i, n]));
      data.edges.forEach((e, i) => (e.source === id || e.target === id) && edges.push([i, e]));
      if (nodes.length === 0 && edges.length === 0) continue;
      queryClient.setQueryData<FullGraphV2Response>(key, {
        ...data,
        nodes: data.nodes.filter((n) => n.id !== id),
        edges: data.edges.filter((e) => e.source !== id && e.target !== id),
      });
      pruned.push({ key, nodes, edges });
    }
    return pruned;
  };

  const restoreGraphs = (pruned: PrunedGraph[]) => {
    for (const { key, nodes, edges } of pruned) {
      const current = queryClient.getQueryData<FullGraphV2Response>(key);
      if (!isGraph(current)) continue; // cleared or replaced (team switch): write nothing
      const present = new Set(current.nodes.map((n) => n.id));
      for (const [, n] of nodes) present.add(n.id);
      const have = new Set(current.edges.map(edgeId));
      const nodeIds = new Set(current.nodes.map((n) => n.id));
      queryClient.setQueryData<FullGraphV2Response>(key, {
        ...current,
        nodes: reinsert(current.nodes, nodes, (n) => !nodeIds.has(n.id)),
        edges: reinsert(current.edges, edges, (e) => !have.has(edgeId(e)) && present.has(e.source) && present.has(e.target)),
      });
    }
  };

  const run = async <T,>(task: () => Promise<T>, quiet = false, deletedId?: string): Promise<T> => {
    try {
      const result = await task();
      refreshGraphV2();
      refreshLens(deletedId);
      return result;
    } catch (error) {
      if (!quiet) notifyError(error);
      throw error;
    }
  };

  return {
    create: (input, options) => run(() => createMutation.mutateAsync(input), options?.quiet),
    // `current` is the importance the detail shows (cached memory): the service sends priority_score only
    // when the importance really changes (QA-018).
    update: (id, input, options) => {
      const current = options?.current ?? queryClient.getQueryData<TMemory>(queryKeys.memories.detail(id))?.importance;
      return run(() => updateMutation.mutateAsync({ id, data: input, current, ifMatch: options?.ifMatch }), options?.quiet);
    },
    // The graph v2 is pruned before the DELETE is sent; on failure only this id's node and edges come back.
    remove: (id, options) =>
      run(async () => {
        const pruned = await pruneGraphs(id);
        // While the DELETE is in flight any graph that lands (SSE or another mutation's refresh, the server
        // still has the node) is pruned again, so the node is neither resurrected nor lost (AC-07).
        const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
          const { query } = event;
          if (event.type !== "updated" || event.action.type !== "success") return;
          if (!graphKey.every((part, i) => query.queryKey[i] === part)) return;
          const data = query.state.data;
          if (!isGraph(data)) return;
          if (!data.nodes.some((n) => n.id === id) && !data.edges.some((e) => e.source === id || e.target === id)) return;
          queryClient.setQueryData<FullGraphV2Response>(query.queryKey, {
            ...data,
            nodes: data.nodes.filter((n) => n.id !== id),
            edges: data.edges.filter((e) => e.source !== id && e.target !== id),
          });
        });
        try {
          await deleteMutation.mutateAsync(id);
          unsubscribe();
          queryClient.removeQueries({ queryKey: queryKeys.memoriesV2.content(id) });
        } catch (error) {
          unsubscribe();
          restoreGraphs(pruned);
          // The in-flight fetch cancelled by the prune is not restarted by anyone else.
          void queryClient.invalidateQueries({ queryKey: graphKey });
          throw error;
        } finally {
          unsubscribe();
        }
      }, options?.quiet, id),
    isCreating: createMutation.isPending,
    isUpdating: updateMutation.isPending,
    isDeleting: deleteMutation.isPending,
  };
}
