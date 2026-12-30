// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiResponse, mockApiError } from '@/test/mocks/api'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { memoryGraphService } = await import('@/services/memory-graph.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// memoryGraphService.getGraph
// ---------------------------------------------------------------------------
describe('memoryGraphService.getGraph', () => {
  const rawGraph = {
    rootMemoryId: 'root-1',
    nodes: [
      {
        id: 'root-1',
        title: 'Auth Design',
        tags: ['auth'],
        priorityScore: 0.85,
        createdAt: '2025-01-01T00:00:00Z',
        invalidatedAt: null,
        depth: 0,
      },
      {
        id: 'node-2',
        title: 'JWT Validation',
        tags: ['jwt'],
        priorityScore: 0.72,
        createdAt: '2025-01-02T00:00:00Z',
        invalidatedAt: null,
        depth: 1,
      },
    ],
    edges: [
      {
        id: 'edge-1',
        sourceId: 'root-1',
        targetId: 'node-2',
        relationType: 'extends',
        strength: 0.92,
        createdBy: 'system:llm',
        createdAt: '2025-01-02T00:00:00Z',
        invalidatedAt: null,
      },
    ],
    stats: { totalNodes: 2, totalEdges: 1, maxDepthReached: 1 },
  }

  it('should return graph data for default filters', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    const result = await memoryGraphService.getGraph('root-1', {
      depth: 2,
      relationTypes: [],
      includeInvalidated: false,
      limit: 50,
      minStrength: 0,
    })

    expect(mockApi.get).toHaveBeenCalledWith(
      expect.stringContaining('/api/memories/root-1/graph')
    )
    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('depth=2'))
    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('limit=50'))
    expect(result.rootMemoryId).toBe('root-1')
    expect(result.nodes).toHaveLength(2)
    expect(result.edges).toHaveLength(1)
    expect(result.stats.totalNodes).toBe(2)
  })

  it('should include relation_types in query when specified', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    await memoryGraphService.getGraph('root-1', {
      depth: 2,
      relationTypes: ['extends', 'depends_on'],
      includeInvalidated: false,
      limit: 50,
      minStrength: 0,
    })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('relation_types=extends')
    expect(url).toContain('relation_types=depends_on')
  })

  it('should include include_invalidated=true when requested', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    await memoryGraphService.getGraph('root-1', {
      depth: 2,
      relationTypes: [],
      includeInvalidated: true,
      limit: 50,
      minStrength: 0,
    })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('include_invalidated=true')
  })

  it('still sends min_strength when minStrength > 0 (AC-09: API parameter stays supported)', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    await memoryGraphService.getGraph('root-1', {
      depth: 2,
      relationTypes: [],
      includeInvalidated: false,
      limit: 50,
      minStrength: 0.4,
    })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('min_strength=0.4')
  })

  it('omits min_strength when minStrength is 0', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    await memoryGraphService.getGraph('root-1', {
      depth: 2,
      relationTypes: [],
      includeInvalidated: false,
      limit: 50,
      minStrength: 0,
    })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).not.toContain('min_strength')
  })

  it('should propagate errors (404, 408)', async () => {
    mockApi.get.mockRejectedValueOnce(mockApiError(404, 'Not found'))

    await expect(
      memoryGraphService.getGraph('bad-id', {
        depth: 2,
        relationTypes: [],
        includeInvalidated: false,
        limit: 50,
        minStrength: 0,
      })
    ).rejects.toThrow()
  })

  it('should map edge relationType correctly', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    const result = await memoryGraphService.getGraph('root-1', {
      depth: 2,
      relationTypes: [],
      includeInvalidated: false,
      limit: 50,
      minStrength: 0,
    })

    expect(result.edges[0].relationType).toBe('extends')
    expect(result.edges[0].strength).toBe(0.92)
  })

  it('keeps the node sector when the API sends it and leaves it undefined otherwise (ALY-128 BR-06)', async () => {
    const withSector = {
      ...rawGraph,
      nodes: [
        { ...rawGraph.nodes[0], sector: 'decisions' },
        rawGraph.nodes[1],
        { ...rawGraph.nodes[1], id: 'node-3', sector: 42 },
      ],
    }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(withSector))

    const result = await memoryGraphService.getGraph('root-1', {
      depth: 1,
      relationTypes: [],
      includeInvalidated: false,
      limit: 40,
      minStrength: 0,
    })

    expect(result.nodes[0].sector).toBe('decisions')
    expect(result.nodes[1].sector).toBeUndefined()
    expect('sector' in result.nodes[1]).toBe(false)
    // A non-string value is not a sector.
    expect(result.nodes[2].sector).toBeUndefined()
  })

  it('passes the abort signal to the request when one is given (ALY-128 AC-02)', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))
    const controller = new AbortController()

    await memoryGraphService.getGraph(
      'root-1',
      { depth: 1, relationTypes: [], includeInvalidated: false, limit: 40, minStrength: 0 },
      { signal: controller.signal },
    )

    expect(mockApi.get).toHaveBeenCalledWith(
      expect.stringContaining('/api/memories/root-1/graph?depth=1&limit=40'),
      { signal: controller.signal },
    )
  })

  it('keeps the single-argument request when no signal is given (v1 callers unchanged)', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawGraph))

    await memoryGraphService.getGraph('root-1', DEFAULT_FILTERS_FOR_V1)

    expect(mockApi.get.mock.calls[0]).toHaveLength(1)
  })
})

const DEFAULT_FILTERS_FOR_V1 = {
  depth: 2 as const,
  relationTypes: [],
  includeInvalidated: false,
  limit: 50,
  minStrength: 0,
}

// ---------------------------------------------------------------------------
// memoryGraphService.getRelations
// ---------------------------------------------------------------------------
describe('memoryGraphService.getRelations', () => {
  const rawRelations = {
    memoryId: 'mem-1',
    outgoing: [
      {
        relationId: 'rel-1',
        relationType: 'extends',
        strength: 0.9,
        invalidatedAt: null,
        peer: { id: 'peer-1', title: 'JWT Validation', invalidatedAt: null },
      },
    ],
    incoming: [
      {
        relationId: 'rel-2',
        relationType: 'caused_by',
        strength: 0.75,
        invalidatedAt: null,
        peer: { id: 'peer-2', title: 'Auth Config', invalidatedAt: null },
      },
    ],
  }

  it('should return relations for a memory', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawRelations))

    const result = await memoryGraphService.getRelations('mem-1')

    expect(mockApi.get).toHaveBeenCalledWith(
      expect.stringContaining('/api/memories/mem-1/relations')
    )
    expect(result.memoryId).toBe('mem-1')
    expect(result.outgoing).toHaveLength(1)
    expect(result.incoming).toHaveLength(1)
  })

  it('should pass direction param when provided', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...rawRelations, incoming: [] }))

    await memoryGraphService.getRelations('mem-1', 'outgoing')

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('direction=outgoing')
  })

  it('should return correct peer shape', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawRelations))

    const result = await memoryGraphService.getRelations('mem-1')

    expect(result.outgoing[0].peer.id).toBe('peer-1')
    expect(result.outgoing[0].peer.title).toBe('JWT Validation')
  })

  it('should propagate errors', async () => {
    mockApi.get.mockRejectedValueOnce(mockApiError(404))

    await expect(memoryGraphService.getRelations('bad-id')).rejects.toThrow()
  })
})
