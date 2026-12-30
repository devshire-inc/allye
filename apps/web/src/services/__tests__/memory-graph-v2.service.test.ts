// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiResponse } from '@/test/mocks/api'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { memoryGraphV2Service } = await import('@/services/memory-graph-v2.service')

beforeEach(() => {
  vi.clearAllMocks()
})

describe('memoryGraphV2Service.getFullGraph', () => {
  it('calls GET /api/memories/graph with include_invalidated=true and no limit param', async () => {
    mockApi.get.mockResolvedValueOnce(
      mockApiResponse({ nodes: [], edges: [], stats: { totalNodes: 0, totalEdges: 0 } })
    )
    await memoryGraphV2Service.getFullGraph()
    expect(mockApi.get).toHaveBeenCalledWith('/api/memories/graph?include_invalidated=true')
  })

  it('defaults missing optional fields on nodes/edges', async () => {
    mockApi.get.mockResolvedValueOnce(
      mockApiResponse({
        nodes: [{ id: 'n1', sector: 'decisions', scope: 'personal' }],
        edges: [{ source: 'n1', target: 'n1', type: 'similar' }],
        stats: {},
      })
    )
    const result = await memoryGraphV2Service.getFullGraph()
    expect(result.nodes[0]).toMatchObject({ id: 'n1', title: null, importance: 0, pinned: false, neighborCount: 0 })
    expect(result.edges[0]).toMatchObject({ strength: 0, invalidatedAt: null })
  })
})
