import api from './api'
import type { GraphResponse, GraphFiltersState, RelationsData } from '@/types/graph.types'

/* eslint-disable @typescript-eslint/no-explicit-any */
function transformGraphData(raw: any): GraphResponse {
  return {
    rootMemoryId: raw.rootMemoryId,
    nodes: (raw.nodes ?? []).map((n: any) => ({
      id: n.id,
      title: n.title ?? null,
      tags: n.tags ?? [],
      priorityScore: n.priorityScore ?? 0,
      createdAt: n.createdAt,
      invalidatedAt: n.invalidatedAt ?? null,
      depth: n.depth ?? 0,
      // Optional (ALY-128): an API without the field leaves it out, so callers fall back to neutral.
      ...(typeof n.sector === 'string' ? { sector: n.sector } : {}),
    })),
    edges: (raw.edges ?? []).map((e: any) => ({
      id: e.id,
      sourceId: e.sourceId,
      targetId: e.targetId,
      relationType: e.relationType,
      strength: e.strength ?? 0,
      createdBy: e.createdBy ?? 'system:embedding',
      createdAt: e.createdAt,
      invalidatedAt: e.invalidatedAt ?? null,
    })),
    stats: {
      totalNodes: raw.stats?.totalNodes ?? 0,
      totalEdges: raw.stats?.totalEdges ?? 0,
      maxDepthReached: raw.stats?.maxDepthReached ?? 0,
    },
  }
}

function transformRelationsData(raw: any): RelationsData {
  const transformEdge = (e: any) => ({
    relationId: e.relationId,
    relationType: e.relationType,
    strength: e.strength ?? 0,
    invalidatedAt: e.invalidatedAt ?? null,
    peer: {
      id: e.peer.id,
      title: e.peer.title ?? null,
      invalidatedAt: e.peer.invalidatedAt ?? null,
    },
  })

  return {
    memoryId: raw.memoryId,
    outgoing: (raw.outgoing ?? []).map(transformEdge),
    incoming: (raw.incoming ?? []).map(transformEdge),
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export const memoryGraphService = {
  /** `options.signal` (optional, ALY-128) lets a query abort the request; without it the call is unchanged. */
  async getGraph(
    id: string,
    filters: GraphFiltersState,
    options?: { signal?: AbortSignal }
  ): Promise<GraphResponse> {
    const params = new URLSearchParams()
    params.append('depth', String(filters.depth))
    params.append('limit', String(filters.limit))
    if (filters.relationTypes.length > 0) {
      filters.relationTypes.forEach((t) => params.append('relation_types', t))
    }
    if (filters.includeInvalidated) {
      params.append('include_invalidated', 'true')
    }
    if (filters.minStrength > 0) {
      params.append('min_strength', String(filters.minStrength))
    }
    const url = `/api/memories/${id}/graph?${params.toString()}`
    const response = options?.signal
      ? await api.get<{ data: unknown }>(url, { signal: options.signal })
      : await api.get<{ data: unknown }>(url)
    const raw = (response.data as { data?: unknown } | undefined)?.data ?? response.data
    return transformGraphData(raw)
  },

  async getRelations(
    id: string,
    direction: 'both' | 'outgoing' | 'incoming' = 'both'
  ): Promise<RelationsData> {
    const params = new URLSearchParams()
    if (direction !== 'both') {
      params.append('direction', direction)
    }
    const qs = params.toString()
    const response = await api.get<{ data: unknown }>(
      `/api/memories/${id}/relations${qs ? `?${qs}` : ''}`
    )
    const raw = (response.data as { data?: unknown } | undefined)?.data ?? response.data
    return transformRelationsData(raw)
  },
}
