import type { RelationTypeV2 } from '@/types/memory-graph-v2.types'

export interface RelationTypeConfig { label: string; color: string; dash: number[]; arrow: boolean }
export const RELATION_TYPE_CONFIG: Record<RelationTypeV2, RelationTypeConfig> = {
  similar:     { label: 'similar',     color: '#7aab8a', dash: [],            arrow: false },
  extends:     { label: 'extends',     color: '#4ade80', dash: [],            arrow: true  },
  caused_by:   { label: 'caused_by',   color: '#f97316', dash: [6, 4],        arrow: true  },
  supersedes:  { label: 'supersedes',  color: '#eab308', dash: [10, 3, 2, 3], arrow: true  },
  contradicts: { label: 'contradicts', color: '#ef4444', dash: [2, 4],        arrow: false },
  depends_on:  { label: 'depends_on',  color: '#60a5fa', dash: [3, 3],        arrow: true  },
}
export const RELATION_TYPE_ORDER: RelationTypeV2[] = ['similar','extends','caused_by','supersedes','contradicts','depends_on']
