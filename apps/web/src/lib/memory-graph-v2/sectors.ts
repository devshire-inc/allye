import type { MemorySectorV2 } from '@/types/memory-graph-v2.types'

export const SECTOR_ORDER: MemorySectorV2[] = ['decisions','knowledge','patterns','incidents','plans','preferences','sessions']
export const SECTOR_COLORS: Record<MemorySectorV2, string> = {
  decisions: '#4ade80', knowledge: '#60a5fa', patterns: '#c084fc',
  incidents: '#f87171', plans: '#fbbf24', preferences: '#f472b6', sessions: '#8fa8b8',
}
export const SECTOR_LABELS: Record<MemorySectorV2, string> = {
  decisions: 'decisions', knowledge: 'knowledge', patterns: 'patterns',
  incidents: 'incidents', plans: 'plans', preferences: 'preferences', sessions: 'sessions',
}
