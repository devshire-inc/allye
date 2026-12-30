// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { filterGraph, countBySector, applyLinkDensity, filtersForView, matchSearch, strongThreshold, dropOrphans, isStripNode } from '../filters'
import { DEFAULT_GRAPH_V2_FILTERS } from '@/types/memory-graph-v2.types'
import type { GraphNodeV2, GraphEdgeV2 } from '@/types/memory-graph-v2.types'

const node = (over: Partial<GraphNodeV2>): GraphNodeV2 => ({
  id: 'n1', title: 'Título', sector: 'decisions', scope: 'personal',
  importance: 0.5, accessCount: 0, pinned: false, createdAt: '2026-01-01',
  neighborCount: 0, ...over,
})

const edge = (source: string, target: string, strength: number, invalidatedAt: string | null = null): GraphEdgeV2 => ({
  source, target, type: 'similar', strength, invalidatedAt,
})

const keys = (edges: GraphEdgeV2[]) => edges.map((e) => `${e.source}-${e.target}`).sort()

describe('filterGraph', () => {
  it('drops nodes whose sector is deselected', () => {
    const nodes = [node({ id: 'a', sector: 'decisions' }), node({ id: 'b', sector: 'sessions' })]
    const filters = { ...DEFAULT_GRAPH_V2_FILTERS, sectors: new Set(['decisions'] as const) }
    const { nodes: out } = filterGraph(nodes, [], filters)
    expect(out.map((n) => n.id)).toEqual(['a'])
  })

  it('keeps every non-invalidated edge between visible nodes by default (no strength gate, AC-07)', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' })]
    const { edges: out } = filterGraph(nodes, [edge('a', 'b', 0.01)], DEFAULT_GRAPH_V2_FILTERS)
    expect(DEFAULT_GRAPH_V2_FILTERS.linkDensity).toBe('all')
    expect(out).toHaveLength(1)
  })

  it('keeps orphan nodes (pinned included) when linkDensity is all', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b', pinned: true })]
    const { nodes: out } = filterGraph(nodes, [], DEFAULT_GRAPH_V2_FILTERS)
    expect(out.map((n) => n.id)).toEqual(['a', 'b'])
  })

  it('drops nodes left without any edge when linkDensity is strong, but keeps strip nodes (AC-08, D-12)', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'c' }), node({ id: 'd', pinned: true })]
    const edges = [edge('a', 'b', 0.9), edge('b', 'c', 0.1)]
    const out = filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity: 'strong' })
    expect(keys(out.edges)).toEqual(['a-b'])
    expect(out.nodes.map((n) => n.id)).toEqual(['a', 'b', 'd'])
  })

  it('drops orphan nodes when linkDensity is strongest (AC-08)', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'z' })]
    const out = filterGraph(nodes, [edge('a', 'b', 0.5)], { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity: 'strongest' })
    expect(out.nodes.map((n) => n.id)).toEqual(['a', 'b'])
  })

  it('computes the strong median from all loaded non-invalidated edges, before sector/scope/search filters (D-08)', () => {
    // Choice documented: filterGraph passes every loaded edge as the basis for Strong's threshold,
    // so the threshold stays stable across filters. Strongest instead ranks among the edges currently shown.
    // Strong: loaded strengths 0.2, 0.4, 0.6, 0.8 -> median 0.5; only a-b (0.4) and a-c (0.6) survive the sector filter.
    const nodes = [
      node({ id: 'a' }), node({ id: 'b' }), node({ id: 'c' }),
      node({ id: 'x', sector: 'sessions' }), node({ id: 'y', sector: 'sessions' }),
    ]
    const edges = [edge('a', 'b', 0.4), edge('a', 'c', 0.6), edge('x', 'y', 0.8), edge('x', 'a', 0.2)]
    const filters = { ...DEFAULT_GRAPH_V2_FILTERS, sectors: new Set(['decisions'] as const), linkDensity: 'strong' as const }
    expect(keys(filterGraph(nodes, edges, filters).edges)).toEqual(['a-c'])
  })

  it('strongest ranks each node among the edges currently shown, not the loaded ones', () => {
    // p and q each have 3 stronger loaded edges to hidden-sector nodes. Among the shown edges,
    // p-q is in both top-3 lists, so it stays and p and q stay visible.
    const nodes = [
      node({ id: 'p' }), node({ id: 'q' }),
      ...['h1', 'h2', 'h3', 'k1', 'k2', 'k3'].map((id) => node({ id, sector: 'sessions' })),
    ]
    const edges = [
      edge('p', 'q', 0.1),
      edge('p', 'h1', 0.9), edge('p', 'h2', 0.8), edge('p', 'h3', 0.7),
      edge('q', 'k1', 0.9), edge('q', 'k2', 0.8), edge('q', 'k3', 0.7),
    ]
    const filters = { ...DEFAULT_GRAPH_V2_FILTERS, sectors: new Set(['decisions'] as const), linkDensity: 'strongest' as const }
    const out = filterGraph(nodes, edges, filters)
    expect(keys(out.edges)).toEqual(['p-q'])
    expect(out.nodes.map((n) => n.id)).toEqual(['p', 'q'])
  })

  it('strongest keeps a visible node\'s strongest visible edges when its strongest loaded edges go to a hidden sector', () => {
    // v's 3 strongest loaded edges go to hidden nodes; among visible edges v keeps v-a, v-b, v-c and drops v-d.
    // a, b, c, d each have 3 stronger visible edges of their own, so only v's own ranking can keep v-a/v-b/v-c.
    const own = (id: string) => [1, 2, 3].map((i) => edge(id, `${id}${i}`, 0.9))
    const nodes = [
      node({ id: 'v' }),
      ...['a', 'b', 'c', 'd'].flatMap((id) => [node({ id }), ...[1, 2, 3].map((i) => node({ id: `${id}${i}` }))]),
      ...['h1', 'h2', 'h3'].map((id) => node({ id, sector: 'sessions' })),
    ]
    const edges = [
      edge('v', 'h1', 0.95), edge('v', 'h2', 0.94), edge('v', 'h3', 0.93),
      edge('v', 'a', 0.6), edge('v', 'b', 0.5), edge('v', 'c', 0.4), edge('v', 'd', 0.1),
      ...own('a'), ...own('b'), ...own('c'), ...own('d'),
    ]
    const filters = { ...DEFAULT_GRAPH_V2_FILTERS, sectors: new Set(['decisions'] as const), linkDensity: 'strongest' as const }
    const out = keys(filterGraph(nodes, edges, filters).edges)
    expect(out).toEqual(expect.arrayContaining(['v-a', 'v-b', 'v-c']))
    expect(out).not.toContain('v-d')
    const outNodes = filterGraph(nodes, edges, filters).nodes
    expect(outNodes.map((n) => n.id)).toContain('v')
  })

  it('strongest with includeInvalidated keeps a strong invalidated edge', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' })]
    const edges = [edge('a', 'b', 0.9, '2026-01-01')]
    const out = filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, includeInvalidated: true, linkDensity: 'strongest' })
    expect(keys(out.edges)).toEqual(['a-b'])
    expect(filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity: 'strongest' }).edges).toHaveLength(0)
  })

  it('strongest ranks canvas nodes among canvas edges only: edges to strip nodes do not take their slots (AC-08, D-12)', () => {
    const nodes = [
      node({ id: 'x' }), node({ id: 'y' }),
      node({ id: 'p1', sector: 'preferences' }), node({ id: 'p2', sector: 'preferences' }),
      node({ id: 'p3', pinned: true }),
    ]
    const edges = [
      edge('x', 'p1', 0.9), edge('x', 'p2', 0.9), edge('x', 'p3', 0.9),
      edge('y', 'p1', 0.9), edge('y', 'p2', 0.9), edge('y', 'p3', 0.9),
      edge('x', 'y', 0.1),
    ]
    const out = filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity: 'strongest' })
    expect(keys(out.edges)).toContain('x-y')
    expect(out.nodes.map((n) => n.id)).toEqual(['x', 'y', 'p1', 'p2', 'p3'])
    // Edges to strip nodes stay available for the strip's chip highlight.
    expect(keys(out.edges)).toEqual(expect.arrayContaining(['x-p1', 'x-p2', 'x-p3']))
  })

  it('keeps strip nodes (pinned or preferences) orphaned under strongest (D-12)', () => {
    const nodes = [
      node({ id: 'a' }), node({ id: 'b' }), node({ id: 'pin', pinned: true }),
      node({ id: 'pref', sector: 'preferences' }), node({ id: 'z' }),
    ]
    const out = filterGraph(nodes, [edge('a', 'b', 0.5)], { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity: 'strongest' })
    expect(out.nodes.map((n) => n.id)).toEqual(['a', 'b', 'pin', 'pref'])
  })

  it('under strong, a preference whose only edge is weak stays (D-12)', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'pref', sector: 'preferences' })]
    const edges = [edge('a', 'b', 0.9), edge('pref', 'a', 0.1), edge('a', 'b', 0.8)]
    const out = filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity: 'strong' })
    expect(out.edges.some((e) => e.source === 'pref')).toBe(false)
    expect(out.nodes.map((n) => n.id)).toEqual(['a', 'b', 'pref'])
  })

  it('with includeInvalidated and strong, invalidated edges stay out of the median but are kept when strong enough', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'c' }), node({ id: 'd' })]
    // median of non-invalidated 0.2, 0.4 = 0.3; invalidated 0.9 is kept, invalidated 0.1 is not
    const edges = [edge('a', 'b', 0.2), edge('a', 'c', 0.4), edge('b', 'c', 0.9, '2026-01-01'), edge('c', 'd', 0.1, '2026-01-01')]
    const out = filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, includeInvalidated: true, linkDensity: 'strong' })
    expect(keys(out.edges)).toEqual(['a-c', 'b-c'])
  })

  it('drops invalidated edges unless includeInvalidated is true', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' })]
    const edges: GraphEdgeV2[] = [{ source: 'a', target: 'b', type: 'similar', strength: 0.9, invalidatedAt: '2026-01-01' }]
    expect(filterGraph(nodes, edges, DEFAULT_GRAPH_V2_FILTERS).edges).toHaveLength(0)
    expect(filterGraph(nodes, edges, { ...DEFAULT_GRAPH_V2_FILTERS, includeInvalidated: true }).edges).toHaveLength(1)
  })

  it('drops edges whose endpoint was filtered out (dangling edge)', () => {
    const nodes = [node({ id: 'a', sector: 'decisions' }), node({ id: 'b', sector: 'sessions' })]
    const edges: GraphEdgeV2[] = [{ source: 'a', target: 'b', type: 'similar', strength: 0.9, invalidatedAt: null }]
    const filters = { ...DEFAULT_GRAPH_V2_FILTERS, sectors: new Set(['decisions'] as const) }
    expect(filterGraph(nodes, edges, filters).edges).toHaveLength(0)
  })

  it('keeps memories without a surviving edge in the list view whatever the link density (BR-01)', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'lonely' }), node({ id: 'pin', pinned: true })]
    const edges = [edge('a', 'b', 0.9)]
    for (const linkDensity of ['strong', 'strongest'] as const) {
      const filters = { ...DEFAULT_GRAPH_V2_FILTERS, linkDensity }
      expect(filterGraph(nodes, edges, filtersForView(filters, 'list')).nodes.map((n) => n.id)).toEqual(['a', 'b', 'lonely', 'pin'])
      // The graph view drops the lonely canvas node but keeps the strip node (D-12).
      expect(filterGraph(nodes, edges, filtersForView(filters, 'graph')).nodes.map((n) => n.id)).toEqual(['a', 'b', 'pin'])
    }
  })

  it('the graph view keeps every node when a search is set; the list view still filters by it (AC-12, BR-01)', () => {
    const nodes = [node({ id: 'a', title: 'Usar pgvector' }), node({ id: 'b', title: 'Outra coisa' })]
    const filters = { ...DEFAULT_GRAPH_V2_FILTERS, search: 'pgvector' }
    expect(filterGraph(nodes, [], filtersForView(filters, 'graph')).nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(filterGraph(nodes, [], filtersForView(filters, 'list')).nodes.map((n) => n.id)).toEqual(['a'])
  })

  it('filters by title search, case-insensitive', () => {
    const nodes = [node({ id: 'a', title: 'Usar pgvector' }), node({ id: 'b', title: 'Outra coisa' })]
    const { nodes: out } = filterGraph(nodes, [], { ...DEFAULT_GRAPH_V2_FILTERS, search: 'PGVECTOR' })
    expect(out.map((n) => n.id)).toEqual(['a'])
  })
})

describe('applyLinkDensity', () => {
  const edges = [edge('a', 'b', 0.1), edge('a', 'c', 0.3), edge('b', 'c', 0.5), edge('c', 'd', 0.7)]

  it('all returns every edge', () => {
    expect(applyLinkDensity(edges, 'all')).toEqual(edges)
  })

  it('strong with no edges keeps nothing and does not throw', () => {
    expect(applyLinkDensity([], 'strong', strongThreshold([]))).toEqual([])
  })

  it('strong keeps every edge when all strengths are equal', () => {
    const equal = [edge('a', 'b', 0.5), edge('b', 'c', 0.5), edge('c', 'd', 0.5)]
    expect(applyLinkDensity(equal, 'strong', strongThreshold(equal))).toHaveLength(3)
  })

  it('strong keeps edges at or above the median strength of the non-invalidated edges', () => {
    // median of 0.1, 0.3, 0.5, 0.7 = 0.4; the invalidated 0.0 edge does not count toward the median
    const withInvalid = [...edges, edge('a', 'd', 0, '2026-01-01')]
    expect(keys(applyLinkDensity(withInvalid, 'strong', strongThreshold(withInvalid)))).toEqual(['b-c', 'c-d'])
  })

  it('strong keeps an edge equal to the median', () => {
    const odd = [edge('a', 'b', 0.1), edge('a', 'c', 0.3), edge('b', 'c', 0.5)]
    expect(keys(applyLinkDensity(odd, 'strong', strongThreshold(odd)))).toEqual(['a-c', 'b-c'])
  })

  it('strong keeps the edges at or above the threshold it is given, not one from its input', () => {
    // threshold from other edges = 0.05, so every input edge passes
    const loaded = [edge('x', 'y', 0.0), edge('x', 'z', 0.1)]
    expect(applyLinkDensity(edges, 'strong', strongThreshold(loaded))).toHaveLength(4)
    expect(keys(applyLinkDensity(edges, 'strong', 0.6))).toEqual(['c-d'])
  })

  it('strongest keeps, for each node, its 3 strongest edges; an edge stays when either endpoint keeps it', () => {
    // hub h has 5 edges; each leaf keeps its only edge, so all 5 stay
    const hub = [edge('h', 'l1', 0.1), edge('h', 'l2', 0.2), edge('h', 'l3', 0.3), edge('h', 'l4', 0.4), edge('h', 'l5', 0.5)]
    expect(applyLinkDensity(hub, 'strongest')).toHaveLength(5)

    // p and q are linked by a weak edge that neither keeps among its top 3
    const dense = [
      edge('p', 'q', 0.05),
      edge('p', 'p1', 0.9), edge('p', 'p2', 0.8), edge('p', 'p3', 0.7),
      edge('q', 'q1', 0.9), edge('q', 'q2', 0.8), edge('q', 'q3', 0.7),
    ]
    const out = keys(applyLinkDensity(dense, 'strongest'))
    expect(out).not.toContain('p-q')
    expect(out).toHaveLength(6)
  })

  it('strongest breaks strength ties deterministically by edge key', () => {
    const tied = [
      edge('p', 'q', 0.5), edge('p', 'b', 0.5), edge('p', 'a', 0.5), edge('p', 'c', 0.5),
      edge('q', 'q1', 0.9), edge('q', 'q2', 0.9), edge('q', 'q3', 0.9),
      edge('a', 'a1', 0.9), edge('a', 'a2', 0.9), edge('a', 'a3', 0.9),
      edge('b', 'b1', 0.9), edge('b', 'b2', 0.9), edge('b', 'b3', 0.9),
      edge('c', 'c1', 0.9), edge('c', 'c2', 0.9), edge('c', 'c3', 0.9),
    ]
    const out = keys(applyLinkDensity(tied, 'strongest'))
    const reversed = [...tied].reverse()
    expect(keys(applyLinkDensity(reversed, 'strongest'))).toEqual(out)
    // p keeps p-a, p-b, p-c (edge-key order); p-q is kept by nobody
    expect(out).toEqual(expect.arrayContaining(['p-a', 'p-b', 'p-c']))
    expect(out).not.toContain('p-q')
  })
})

describe('strongThreshold', () => {
  it('is the median strength of the non-invalidated edges (D-08)', () => {
    expect(strongThreshold([edge('a', 'b', 0.1), edge('a', 'c', 0.3), edge('b', 'c', 0.5), edge('c', 'd', 0.7)])).toBeCloseTo(0.4)
    expect(strongThreshold([edge('a', 'b', 0.2), edge('a', 'c', 0.9, '2026-01-01'), edge('b', 'c', 0.4), edge('c', 'd', 0.6)])).toBeCloseTo(0.4)
  })

  it('is 0 when there are no edges', () => {
    expect(strongThreshold([])).toBe(0)
  })
})

describe('matchSearch (AC-12)', () => {
  const nodes = [
    node({ id: 'z', title: 'Use pgvector for search' }),
    node({ id: 'b', title: 'Bun runtime' }),
    node({ id: 'a', title: 'PGVECTOR index tuning' }),
    node({ id: 'y', title: 'Use pgvector for search' }),
    node({ id: 'n', title: null }),
  ]

  it('matches titles case-insensitively, ordered by title then id', () => {
    expect(matchSearch(nodes, 'PgVector')).toEqual(['a', 'y', 'z'])
  })

  it('trims the query', () => {
    expect(matchSearch(nodes, '  bun  ')).toEqual(['b'])
  })

  it('returns [] for an empty or blank query', () => {
    expect(matchSearch(nodes, '')).toEqual([])
    expect(matchSearch(nodes, '   ')).toEqual([])
  })

  it('returns [] when nothing matches and ignores nodes without a title', () => {
    expect(matchSearch(nodes, 'nothing here')).toEqual([])
  })

  it('order does not depend on the input order', () => {
    expect(matchSearch([...nodes].reverse(), 'pgvector')).toEqual(['a', 'y', 'z'])
  })
})

describe('countBySector', () => {
  it('counts nodes per sector', () => {
    const nodes = [node({ id: 'a', sector: 'decisions' }), node({ id: 'b', sector: 'decisions' }), node({ id: 'c', sector: 'sessions' })]
    expect(countBySector(nodes)).toEqual({ decisions: 2, sessions: 1 })
  })
})

describe('dropOrphans (AC-08)', () => {
  it('keeps only nodes that are an endpoint of some edge, in input order', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'c' })]
    expect(dropOrphans(nodes, [edge('c', 'a', 0.5)]).map((n) => n.id)).toEqual(['a', 'c'])
  })

  it('returns no nodes when there are no edges', () => {
    expect(dropOrphans([node({ id: 'a' })], [])).toEqual([])
  })
})

describe('isStripNode (D-12)', () => {
  it('is true for pinned nodes and for any preference, pinned or not', () => {
    expect(isStripNode(node({ pinned: true, sector: 'decisions' }))).toBe(true)
    expect(isStripNode(node({ pinned: false, sector: 'preferences' }))).toBe(true)
    expect(isStripNode(node({ pinned: false, sector: 'decisions' }))).toBe(false)
  })
})
