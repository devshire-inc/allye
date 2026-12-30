export type RelationType = 'similar' | 'extends' | 'depends_on' | 'caused_by'

export type CreatedBy = 'system:llm' | 'system:embedding' | 'user'

export interface MemoryNode {
  id: string
  title: string | null
  tags: string[]
  priorityScore: number
  createdAt: string
  invalidatedAt: string | null
  depth: 0 | 1 | 2 | 3
  /** The memory's sector as the API sends it (ALY-128 BR-06); absent on an API without the field. Untrusted. */
  sector?: string
}

export interface MemoryEdge {
  id: string
  sourceId: string
  targetId: string
  relationType: RelationType
  strength: number
  createdBy: CreatedBy
  createdAt: string
  invalidatedAt: string | null
}

export interface GraphStats {
  totalNodes: number
  totalEdges: number
  maxDepthReached: number
}

export interface GraphResponse {
  rootMemoryId: string
  nodes: MemoryNode[]
  edges: MemoryEdge[]
  stats: GraphStats
}

/** Aliases used by the v1 memories graph components (src/components/memories/graph). */
export type GraphNode = MemoryNode
export type GraphEdge = MemoryEdge
export type GraphData = GraphResponse

export interface RelationPeer {
  id: string
  title: string | null
  invalidatedAt: string | null
}

export interface RelationEdge {
  relationId: string
  relationType: RelationType
  strength: number
  invalidatedAt: string | null
  peer: RelationPeer
}

export interface RelationsData {
  memoryId: string
  outgoing: RelationEdge[]
  incoming: RelationEdge[]
}

export interface GraphFiltersState {
  depth: 1 | 2 | 3 | 4
  relationTypes: RelationType[]
  includeInvalidated: boolean
  limit: number
  minStrength: number
}
