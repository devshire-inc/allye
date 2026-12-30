import api from './api'
import type { FullGraphV2Response } from '@/types/memory-graph-v2.types'

/* eslint-disable @typescript-eslint/no-explicit-any */
function transform(raw: any): FullGraphV2Response {
  return {
    nodes: (raw.nodes ?? []).map((n: any) => ({
      id: n.id,
      title: n.title ?? null,
      sector: n.sector,
      scope: n.scope,
      importance: n.importance ?? 0,
      accessCount: n.accessCount ?? 0,
      pinned: !!n.pinned,
      createdAt: n.createdAt,
      neighborCount: n.neighborCount ?? 0,
    })),
    edges: (raw.edges ?? []).map((e: any) => ({
      source: e.source,
      target: e.target,
      type: e.type,
      strength: e.strength ?? 0,
      invalidatedAt: e.invalidatedAt ?? null,
    })),
    stats: {
      totalNodes: raw.stats?.totalNodes ?? 0,
      totalEdges: raw.stats?.totalEdges ?? 0,
    },
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export const memoryGraphV2Service = {
  async getFullGraph(): Promise<FullGraphV2Response> {
    // No `limit` param — always fetch everything (backend cap removed).
    // include_invalidated=true so the client can toggle the "incluir
    // invalidadas" filter without refetching.
    const response = await api.get<{ data: unknown }>(
      '/api/memories/graph?include_invalidated=true'
    )
    const raw = (response.data as { data?: unknown }).data ?? response.data
    return transform(raw)
  },

  async getMemoryContent(id: string): Promise<{ id: string; title: string | null; content: string }> {
    const response = await api.get<{ data: unknown }>(`/api/memories/${id}?content=true`)
    const raw = (response.data as { data?: unknown }).data ?? response.data
    const r = raw as { id: string; title?: string | null; content?: string }
    return { id: r.id, title: r.title ?? null, content: r.content ?? '' }
  },
}
