/**
 * Memory categories derived from `tags[0]`. The first tag acts as the semantic category. Unknown first tags
 * resolve to `null` (renders neutral) so the UI never blocks.
 */

export type MemoryCategory =
  | 'session'
  | 'session-state'
  | 'decision'
  | 'architecture'
  | 'planning'
  | 'snippet'
  | 'context'

export const MEMORY_CATEGORIES: MemoryCategory[] = [
  'session',
  'session-state',
  'decision',
  'architecture',
  'planning',
  'snippet',
  'context',
]

// Harmonized with the forest-green theme. Each category gets a
// distinct hue while staying within a saturation/lightness range
// that works in both light and dark mode alongside the primary green.
export const CATEGORY_COLORS: Record<MemoryCategory, string> = {
  session: '#22c55e',
  'session-state': '#10b981',
  decision: '#f59e0b',
  architecture: '#8b5cf6',
  planning: '#3b82f6',
  snippet: '#64748b',
  context: '#06b6d4',
}

export const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  session: 'session',
  'session-state': 'session-state',
  decision: 'decision',
  architecture: 'architecture',
  planning: 'planning',
  snippet: 'snippet',
  context: 'context',
}

const CATEGORY_SET = new Set<MemoryCategory>(MEMORY_CATEGORIES)

export function getCategoryFromTags(
  tags: readonly string[] | null | undefined,
): MemoryCategory | null {
  if (!tags || tags.length === 0) return null
  const first = tags[0]?.toLowerCase().trim()
  if (!first) return null
  return CATEGORY_SET.has(first as MemoryCategory)
    ? (first as MemoryCategory)
    : null
}

export function getCategoryColor(category: MemoryCategory | null): string {
  if (!category) return 'hsl(var(--muted-foreground))'
  return CATEGORY_COLORS[category]
}
