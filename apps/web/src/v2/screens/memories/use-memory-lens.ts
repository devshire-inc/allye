import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";

import type { ForceGraphData, ForceGraphLink, ForceGraphNode } from "@v2/patterns";
import type { PillTone } from "@v2/ui";
import { queryKeys } from "@/lib/query-keys";
import { SECTOR_ORDER } from "@/lib/memory-graph-v2/sectors";
import { memoryGraphService } from "@/services/memory-graph.service";
import type { GraphFiltersState, GraphResponse, MemoryEdge } from "@/types/graph.types";
import type { MemorySectorV2, RelationTypeV2 } from "@/types/memory-graph-v2.types";

import { INVALIDATED_STYLE, RELATION_STYLE, SECTOR_TONE } from "./graph/tones";

// Data of the reader's lens (ALY-128.1; BR-01, BR-06, AC-02, AC-03, AC-04, D-33, D-34, D-37). The bounded
// neighbourhood of ONE memory from `GET /memories/:id/graph` (memoryGraphService.getGraph, never the full-graph
// endpoint): depth clamped to 1|2 (default 1), at most LENS_LIMIT nodes, no invalidated relations.
//  - Cache: `queryKeys.memories.lens(team, id, depth)`; the team is the active one (`allye_current_team_id`, the
//    source the api client sends as X-Team-Id). While the selected memory changes the previous graph stays
//    (`isPlaceholderData`); a response for another id lands under its own key and never renders here.
//  - Closing (`enabled` false) aborts the in-flight request through the query signal; a changed id aborts the old
//    one too (TanStack cancels a query that loses its last observer when the signal was consumed).
//  - Output: ForceGraphData for GraphViewport + forceGraphAdapter (tone from the node `sector`, neutral without a
//    known one; the root is `selectedId`), counts, `truncated` at LENS_LIMIT nodes, and the NEIGHBOURS list (root
//    excluded, depth ascending then importance descending, relation type of the strongest incident edge).
//  - Titles are UNTRUSTED: they come out as plain text (control and bidi characters stripped, markup kept as
//    literal characters); the hook builds no HTML. Callers render them as React text only.

export const LENS_LIMIT = 40;
const UNTITLED = "Untitled";

export type LensDepth = 1 | 2;

export interface MemoryLensInput {
  /** The memory the lens is centred on; without one nothing is requested. */
  memoryId: string | undefined;
  /** Requested depth, clamped to 1|2 (default 1). */
  depth?: number;
  /** The lens is open. False never requests and aborts a request in flight. */
  enabled: boolean;
}

export interface LensNeighbour {
  id: string;
  /** Plain text (cleaned), "Untitled" when empty. */
  title: string;
  /** A known sector, else undefined. */
  sector: MemorySectorV2 | undefined;
  /** Sector tone, neutral without a known sector. */
  tone: PillTone;
  depth: number;
  /** The node's priorityScore. */
  importance: number;
  /** Relation type of the strongest edge touching this node; undefined when none is returned. */
  relationType: MemoryEdge["relationType"] | undefined;
}

export interface MemoryLensError {
  /** `not-found`: 404 (the lens shows "not available"); `timeout`: 408; `other`: show the server message. */
  kind: "not-found" | "timeout" | "other";
  status: number | undefined;
  /** The thrown value, for `toUserError(cause)`. */
  cause: unknown;
}

export interface MemoryLensResult {
  /** Input of GraphViewport with forceGraphAdapter (the caller adds `onNodeClick` / `onNodeHover`); null without data. */
  graph: ForceGraphData | null;
  /** Root of the data shown (the previous memory while `isPlaceholderData`). */
  rootId: string | null;
  neighbours: LensNeighbour[];
  /** Nodes (root included) and drawn relations. */
  counts: { memories: number; relations: number };
  /** "N memories · M relations". */
  countsLabel: string;
  /** LENS_LIMIT nodes came back: the neighbourhood may be cut ("Showing first 40"). */
  truncated: boolean;
  /** The API's node total when it is larger than what came back. */
  total: number | undefined;
  /** First request in flight, nothing to show yet. */
  isLoading: boolean;
  isFetching: boolean;
  /** The data shown is the previous memory's, kept while the selected one loads. */
  isPlaceholderData: boolean;
  error: MemoryLensError | null;
  refetch: () => void;
}

function clampDepth(depth: number | undefined): LensDepth {
  return typeof depth === "number" && Number.isFinite(depth) && depth >= 2 ? 2 : 1;
}

// Same source the api client (X-Team-Id) and the reader hooks (hooks/use-memories.ts) read for the active team.
function currentTeamId(): string {
  return localStorage.getItem("allye_current_team_id") || "";
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === "number" ? status : undefined;
}

// 404 (not visible / gone) and 408 (timeout) are answers, not glitches: shown at once. Anything else retries once.
function retry(count: number, error: unknown): boolean {
  const status = statusOf(error);
  return status !== 404 && status !== 408 && count < 1;
}

// C0 / C1 controls and line separators become one space; zero-width and bidi controls are removed.
// eslint-disable-next-line no-control-regex
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const INVISIBLE = /[\u200b\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

function plainTitle(title: string | null): string {
  if (typeof title !== "string") return UNTITLED;
  const text = title.replace(INVISIBLE, "").replace(CONTROL_RUN, " ").replace(/ {2,}/g, " ").trim();
  return text || UNTITLED;
}

function knownSector(sector: string | undefined): MemorySectorV2 | undefined {
  return SECTOR_ORDER.find((id) => id === sector);
}

function linkOf(edge: MemoryEdge): ForceGraphLink {
  const type = edge.relationType as string;
  const style = edge.invalidatedAt
    ? INVALIDATED_STYLE
    : Object.hasOwn(RELATION_STYLE, type)
      ? RELATION_STYLE[type as RelationTypeV2]
      : {};
  return { source: edge.sourceId, target: edge.targetId, ...style };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

interface LensView {
  graph: ForceGraphData;
  rootId: string;
  neighbours: LensNeighbour[];
  counts: { memories: number; relations: number };
  truncated: boolean;
  total: number | undefined;
}

function toLensView(data: GraphResponse): LensView {
  const rootId = data.rootMemoryId;
  const ids = new Set(data.nodes.map((n) => n.id));
  const edges = data.edges.filter((e) => ids.has(e.sourceId) && ids.has(e.targetId));

  // Strongest incident edge per node (first one wins a tie).
  const strongest = new Map<string, MemoryEdge>();
  for (const edge of edges) {
    for (const end of [edge.sourceId, edge.targetId]) {
      const best = strongest.get(end);
      if (!best || edge.strength > best.strength) strongest.set(end, edge);
    }
  }

  const nodes: ForceGraphNode[] = [];
  const neighbours: LensNeighbour[] = [];
  for (const n of data.nodes) {
    const sector = knownSector(n.sector);
    const tone: PillTone = sector ? SECTOR_TONE[sector] : "neutral";
    const title = plainTitle(n.title);
    nodes.push({ id: n.id, label: title, tone });
    if (n.id === rootId) continue;
    neighbours.push({
      id: n.id,
      title,
      sector,
      tone,
      depth: n.depth,
      importance: n.priorityScore,
      relationType: strongest.get(n.id)?.relationType,
    });
  }
  neighbours.sort((a, b) => a.depth - b.depth || b.importance - a.importance);

  const links = edges.map(linkOf);
  return {
    graph: { nodes, links, selectedId: rootId },
    rootId,
    neighbours,
    counts: { memories: nodes.length, relations: links.length },
    truncated: data.nodes.length >= LENS_LIMIT,
    total: data.stats.totalNodes > data.nodes.length ? data.stats.totalNodes : undefined,
  };
}

export function useMemoryLens({ memoryId, depth, enabled }: MemoryLensInput): MemoryLensResult {
  const queryClient = useQueryClient();
  const teamId = currentTeamId();
  const lensDepth = clampDepth(depth);
  const id = memoryId ?? "";
  const active = enabled && id !== "";

  const query = useQuery({
    queryKey: queryKeys.memories.lens(teamId, id, lensDepth),
    queryFn: ({ signal }) => {
      const filters: GraphFiltersState = {
        depth: lensDepth,
        limit: LENS_LIMIT,
        relationTypes: [],
        includeInvalidated: false,
        minStrength: 0,
      };
      return memoryGraphService.getGraph(id, filters, { signal });
    },
    enabled: active,
    placeholderData: keepPreviousData,
    retry,
  });

  // Closing keeps the observer on the same key, so TanStack would let the request run: abort it here.
  useEffect(() => {
    if (active || id === "") return;
    void queryClient.cancelQueries({ queryKey: queryKeys.memories.lens(teamId, id, lensDepth), exact: true });
  }, [active, queryClient, teamId, id, lensDepth]);

  const view = useMemo(() => (query.data ? toLensView(query.data) : null), [query.data]);

  const error = useMemo<MemoryLensError | null>(() => {
    if (!query.isError) return null;
    const status = statusOf(query.error);
    const kind = status === 404 ? "not-found" : status === 408 ? "timeout" : "other";
    return { kind, status, cause: query.error };
  }, [query.isError, query.error]);

  const { refetch: refetchQuery } = query;
  const refetch = useCallback(() => void refetchQuery(), [refetchQuery]);

  const counts = view?.counts ?? { memories: 0, relations: 0 };
  return {
    graph: view?.graph ?? null,
    rootId: view?.rootId ?? null,
    neighbours: view?.neighbours ?? [],
    counts,
    countsLabel: `${plural(counts.memories, "memory", "memories")} · ${plural(counts.relations, "relation", "relations")}`,
    truncated: view?.truncated ?? false,
    total: view?.total,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isPlaceholderData: query.isPlaceholderData,
    error,
    refetch,
  };
}
