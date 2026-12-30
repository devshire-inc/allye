export type MemorySectorV2 =
  | 'decisions' | 'knowledge' | 'patterns' | 'incidents'
  | 'plans' | 'preferences' | 'sessions'

export type MemoryScopeV2 = 'personal' | 'team'

export type RelationTypeV2 =
  | 'similar' | 'extends' | 'caused_by'
  | 'supersedes' | 'contradicts' | 'depends_on'

export interface GraphNodeV2 {
  id: string
  title: string | null
  sector: MemorySectorV2
  scope: MemoryScopeV2
  importance: number // priorityScore, 0-1 from API but design treats as 0-100 scale for radius/bars — see Task 6 note
  accessCount: number
  pinned: boolean
  createdAt: string
  neighborCount: number
}

export interface GraphEdgeV2 {
  source: string
  target: string
  type: RelationTypeV2
  strength: number
  invalidatedAt: string | null // present when include_invalidated=true was fetched
}

export interface FullGraphV2Response {
  nodes: GraphNodeV2[]
  edges: GraphEdgeV2[]
  stats: { totalNodes: number; totalEdges: number }
}

// Client-side link-density presets (D-08). Replaces the old raw min_strength control.
export type LinkDensityV2 = 'all' | 'strong' | 'strongest'

export interface MemoryGraphV2Filters {
  sectors: Set<MemorySectorV2>
  scope: 'both' | MemoryScopeV2
  search: string
  linkDensity: LinkDensityV2
  includeInvalidated: boolean
}

export const DEFAULT_GRAPH_V2_FILTERS: MemoryGraphV2Filters = {
  sectors: new Set(['decisions','knowledge','patterns','incidents','plans','preferences','sessions']),
  scope: 'both',
  search: '',
  linkDensity: 'all',
  includeInvalidated: false,
}

export type ClusterZoneStyleV2 = 'area' | 'outline' | 'physics'
export type NodeSizeMetricV2 = 'neighbors' | 'importance'
// D-10: 'sessions' was removed; sector anchors already isolate that region.
export const CLUSTER_MODES_V2 = ['sector', 'community'] as const
export type ClusterModeV2 = (typeof CLUSTER_MODES_V2)[number]

export interface MemoryGraphV2Tweaks {
  clusterZoneStyle: ClusterZoneStyleV2
  clusterMode: ClusterModeV2
  nodeSizeMetric: NodeSizeMetricV2
  simulateCut: boolean
}

export const SIMULATED_CUT_SIZE = 500
