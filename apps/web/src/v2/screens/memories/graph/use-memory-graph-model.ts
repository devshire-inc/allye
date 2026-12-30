import { useMemo, useState } from "react";

import type { ForceGraphData, ForceGraphGroup, ForceGraphLink, ForceGraphNode } from "@v2/patterns";
import { useMemoryGraphV2 } from "@/hooks/use-memory-graph-v2";
import { detectCommunities } from "@/lib/memory-graph-v2/community-detection";
import { countBySector, dropOrphans, filterGraph, filtersForView, isStripNode, matchSearch } from "@/lib/memory-graph-v2/filters";
import { nodeRadius } from "@/lib/memory-graph-v2/layout-2d";
import { createPositionCache } from "@/lib/memory-graph-v2/position-cache";
import { computeHotNodeIds, recencyFactor } from "@/lib/memory-graph-v2/relevance";
import { RING_SECTOR_ORDER, computeSectorAnchors } from "@/lib/memory-graph-v2/sector-anchors";
import { fitNodeFilter } from "@/lib/memory-graph-v2/viewport-fit";
import {
  DEFAULT_GRAPH_V2_FILTERS,
  type ClusterModeV2,
  type GraphEdgeV2,
  type GraphNodeV2,
  type MemoryGraphV2Filters,
  type MemorySectorV2,
} from "@/types/memory-graph-v2.types";

import { COMMUNITY_TONES, INVALIDATED_STYLE, RELATION_STYLE, SECTOR_TONE } from "./tones";

// State and derivations of the memory graph screen (ALY-75.4b). Ported from v1
// pages/memories/MemoryGraphV2Page.tsx (ALY-56 behaviour, no ALY-59 / ALY-60 additions) on the shared lib:
// filters, sector anchors, position cache, viewport fit, relevance, community detection.

export type GraphView = "graph" | "list";
export type EmptyReason = "no-data" | "pinned-only" | "filtered";

export function isDefaultFilters(f: MemoryGraphV2Filters): boolean {
  const d = DEFAULT_GRAPH_V2_FILTERS;
  return (
    f.scope === d.scope &&
    f.search === d.search &&
    f.linkDensity === d.linkDensity &&
    f.includeInvalidated === d.includeInvalidated &&
    f.sectors.size === d.sectors.size &&
    [...d.sectors].every((s) => f.sectors.has(s))
  );
}

const NO_NODES: GraphNodeV2[] = [];
const NO_EDGES: GraphEdgeV2[] = [];

// `openId` is the memory open in the group's detail sheet: it is the selection while open, else the ?root= memory.
export function useMemoryGraphModel(rootId: string | undefined, openId: string | null) {
  const query = useMemoryGraphV2();
  const [filters, setFilters] = useState<MemoryGraphV2Filters>(DEFAULT_GRAPH_V2_FILTERS);
  const [clusterMode, setClusterMode] = useState<ClusterModeV2>("sector");
  const [view, setViewState] = useState<GraphView>("graph");
  // The hovered / focused pinned chip; wins over the search highlight.
  const [chipId, setChipId] = useState<string | null>(null);
  // Current search match; back to the first one when the query changes. `seq` re-centres the camera: it grows on
  // every Enter / Next match, on a new query and on a new root.
  const [cursor, setCursor] = useState({ query: "", index: 0, seq: 0 });
  const [seenRoot, setSeenRoot] = useState(rootId);
  // Lives here so the layout survives the List -> Graph remount (M37).
  const [positions] = useState(createPositionCache);

  const allNodes = query.data?.nodes ?? NO_NODES;
  const allEdges = query.data?.edges ?? NO_EDGES;

  const selectedId = openId ?? rootId ?? null;

  // A new ?root= re-centres (derived state from the previous render).
  if (seenRoot !== rootId) {
    setSeenRoot(rootId);
    setCursor((c) => ({ ...c, seq: c.seq + 1 }));
  }

  const { sectors, scope, linkDensity, includeInvalidated, search } = filters;
  // Graph view: search only highlights, so the canvas data keeps its identity while typing. List view: the
  // list owns its own search, so the graph search does not apply there.
  const viewFilters = useMemo(
    () => filtersForView({ sectors, scope, linkDensity, includeInvalidated, search: "" }, view),
    [sectors, scope, linkDensity, includeInvalidated, view],
  );
  const { nodes: visibleNodes, edges: visibleEdges } = useMemo(
    () => filterGraph(allNodes, allEdges, viewFilters),
    [allNodes, allEdges, viewFilters],
  );
  const sectorCounts = useMemo(() => countBySector(allNodes), [allNodes]);

  // The anchor ring is built from every loaded canvas-eligible node, before any filter (AC-01, BR-02, D-06).
  const anchorKey = useMemo(() => {
    const counts = countBySector(allNodes.filter((n) => !isStripNode(n)));
    return RING_SECTOR_ORDER.map((s) => counts[s] ?? 0).join(",");
  }, [allNodes]);
  const sectorGroups = useMemo<ForceGraphGroup[]>(() => {
    const values = anchorKey.split(",").map(Number);
    const counts: Partial<Record<MemorySectorV2, number>> = {};
    RING_SECTOR_ORDER.forEach((s, i) => {
      counts[s] = values[i];
    });
    const anchors = computeSectorAnchors(counts);
    return RING_SECTOR_ORDER.flatMap((sector) => {
      const anchor = anchors.get(sector);
      return anchor
        ? [{ id: sector, label: sector, tone: SECTOR_TONE[sector], anchor: { x: anchor.x, y: anchor.y }, halo: true }]
        : [];
    });
  }, [anchorKey]);

  // Graph view (D-12): strip nodes go to the strip; edges touching them stay off the canvas but feed the chip
  // highlight. Under Strong / Strongest a canvas node left without an edge is hidden too.
  const { graphNodes, graphEdges, pinnedNodes } = useMemo(() => {
    const canvas: GraphNodeV2[] = [];
    const pinned: GraphNodeV2[] = [];
    visibleNodes.forEach((n) => (isStripNode(n) ? pinned : canvas).push(n));
    const pinnedIds = new Set(pinned.map((n) => n.id));
    const edges = pinnedIds.size === 0 ? visibleEdges : visibleEdges.filter((e) => !pinnedIds.has(e.source) && !pinnedIds.has(e.target));
    return {
      graphNodes: linkDensity === "all" ? canvas : dropOrphans(canvas, edges),
      graphEdges: edges,
      pinnedNodes: pinned,
    };
  }, [visibleNodes, visibleEdges, linkDensity]);

  const pinnedLinks = useMemo(() => {
    const links = new Map<string, Set<string>>();
    pinnedNodes.forEach((n) => links.set(n.id, new Set()));
    visibleEdges.forEach((e) => {
      links.get(e.source)?.add(e.target);
      links.get(e.target)?.add(e.source);
    });
    return links;
  }, [pinnedNodes, visibleEdges]);

  // --- search (graph view only) ---
  const matches = useMemo(() => (view === "graph" ? matchSearch(graphNodes, search) : []), [view, graphNodes, search]);
  let cursorIndex = cursor.index;
  if (cursor.query !== search) {
    cursorIndex = 0;
    setCursor({ query: search, index: 0, seq: cursor.seq + 1 });
  }
  const activeIndex = matches.length > 0 ? cursorIndex % matches.length : 0;
  const nextMatch = () => {
    if (matches.length === 0) return;
    setCursor({ query: search, index: (activeIndex + 1) % matches.length, seq: cursor.seq + 1 });
  };

  // --- highlight and focus ---
  const searchIds = useMemo(() => (matches.length > 0 ? new Set(matches) : null), [matches]);
  const selectionIds = useMemo<ReadonlySet<string> | null>(() => {
    const links = selectedId ? pinnedLinks.get(selectedId) : undefined;
    return links && links.size > 0 ? links : null;
  }, [selectedId, pinnedLinks]);
  const chipIds = chipId ? (pinnedLinks.get(chipId) ?? null) : null;
  const highlightIds = useMemo<ReadonlySet<string> | null>(() => {
    if (chipIds) return chipIds;
    if (searchIds && selectionIds) return new Set([...searchIds, ...selectionIds]);
    return searchIds ?? selectionIds;
  }, [chipIds, searchIds, selectionIds]);

  const canvasIds = useMemo(() => new Set(graphNodes.map((n) => n.id)), [graphNodes]);
  const focusId = matches.length > 0 ? matches[activeIndex] : rootId && canvasIds.has(rootId) ? rootId : null;
  const focus = useMemo(() => (focusId ? { id: focusId, seq: cursor.seq } : null), [focusId, cursor.seq]);
  const canvasSelectedId = !chipIds && selectedId && canvasIds.has(selectedId) ? selectedId : undefined;

  // --- canvas data ---
  const communities = useMemo(
    () => (clusterMode === "community" ? detectCommunities(graphNodes, graphEdges) : null),
    [clusterMode, graphNodes, graphEdges],
  );
  const { communityGroups, groupOfNode } = useMemo(() => {
    if (!communities) return { communityGroups: null, groupOfNode: null };
    const sizes = new Map<number, number>();
    graphNodes.forEach((n) => {
      const id = communities.get(n.id);
      if (id !== undefined) sizes.set(id, (sizes.get(id) ?? 0) + 1);
    });
    const ranked = [...sizes].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const groupById = new Map(ranked.map(([id], i) => [id, `community-${i + 1}`]));
    const groups: ForceGraphGroup[] = ranked.map(([, count], i) => ({
      id: `community-${i + 1}`,
      tone: COMMUNITY_TONES[i % COMMUNITY_TONES.length],
      halo: count > 1,
    }));
    return { communityGroups: groups, groupOfNode: new Map(graphNodes.map((n) => [n.id, groupById.get(communities.get(n.id) ?? -1)])) };
  }, [communities, graphNodes]);

  const canvasNodes = useMemo<ForceGraphNode[]>(() => {
    const now = Date.now();
    const hot = computeHotNodeIds(graphNodes, now);
    const toneOfGroup = new Map((communityGroups ?? []).map((g) => [g.id, g.tone]));
    return graphNodes.map((n) => {
      const community = groupOfNode?.get(n.id);
      return {
        id: n.id,
        label: n.title ?? "Untitled",
        tone: community ? toneOfGroup.get(community) : SECTOR_TONE[n.sector],
        radius: nodeRadius(n, "neighbors"),
        group: community ?? n.sector,
        opacity: recencyFactor(n.createdAt, now),
        halo: hot.has(n.id),
        hollow: n.scope === "team",
      };
    });
  }, [graphNodes, communityGroups, groupOfNode]);

  const canvasLinks = useMemo<ForceGraphLink[]>(
    () =>
      graphEdges.map((e) => {
        const style = e.invalidatedAt ? INVALIDATED_STYLE : RELATION_STYLE[e.type];
        return { source: e.source, target: e.target, tone: style.tone, dashed: style.dashed };
      }),
    [graphEdges],
  );

  // Nodes the camera fit leaves out (isolated outliers), from the layout the cache remembers.
  const fitExcludeIds = useMemo<ReadonlySet<string> | undefined>(() => {
    const degree = new Map<string, number>();
    graphEdges.forEach((e) => {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    });
    const placed = graphNodes.map((n) => ({ id: n.id, x: positions.get(n.id)?.x, y: positions.get(n.id)?.y }));
    const keep = fitNodeFilter(placed, degree);
    const excluded = graphNodes.filter((n) => !keep({ id: n.id })).map((n) => n.id);
    return excluded.length > 0 ? new Set(excluded) : undefined;
  }, [graphNodes, graphEdges, positions]);

  const groups = communityGroups ?? sectorGroups;

  // --- empty states (M35) ---
  const onlyStripMatches = useMemo(() => {
    if (view !== "graph" || graphNodes.length > 0 || pinnedNodes.length === 0) return false;
    if (linkDensity === "all") return true;
    return filterGraph(allNodes, allEdges, { ...viewFilters, linkDensity: "all" }).nodes.every(isStripNode);
  }, [view, graphNodes.length, pinnedNodes.length, linkDensity, allNodes, allEdges, viewFilters]);
  const emptyReason: EmptyReason = allNodes.length === 0 ? "no-data" : onlyStripMatches ? "pinned-only" : "filtered";

  const nodeById = useMemo(() => new Map(allNodes.map((n) => [n.id, n])), [allNodes]);

  const data = useMemo<Omit<ForceGraphData, "onNodeClick" | "onNodeHover">>(
    () => ({
      nodes: canvasNodes,
      links: canvasLinks,
      groups,
      selectedId: canvasSelectedId,
      highlightIds,
      focus,
      fitExcludeIds,
      positions,
    }),
    [canvasNodes, canvasLinks, groups, canvasSelectedId, highlightIds, focus, fitExcludeIds, positions],
  );

  return {
    query,
    filters,
    setFilters,
    resetFilters: () => setFilters(DEFAULT_GRAPH_V2_FILTERS),
    canReset: !isDefaultFilters(filters),
    clusterMode,
    setClusterMode,
    view,
    setView: (next: GraphView) => {
      setChipId(null);
      setViewState(next);
    },
    sectorCounts,
    pinnedNodes,
    setChipId,
    nodeById,
    visibleNodes,
    visibleEdges,
    graphNodes,
    graphEdges,
    data,
    search: { matches: matches.length, index: activeIndex, next: nextMatch },
    emptyReason,
    communityCount: communityGroups?.length ?? 0,
  };
}
