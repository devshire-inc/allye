import type {
  ActionSource,
  EpicStatus,
  ProjectPriority,
  ProjectStatus,
  SpecStatus,
  SpecType,
  TaskStatus,
} from '@/types/projects.types'

/** Visual config for a status/enum value (same token style as DOC_STATUSES). */
export interface StatusVisual {
  label: string
  /** Text color classes. */
  color: string
  /** Background + border classes (chip). */
  bg: string
  /** Solid color for dots / charts. */
  hex: string
}

/** Fixed spec board columns (D-03). `cancelled` is appended only when "Show cancelled" is on (D-34). */
export const SPEC_COLUMNS: SpecStatus[] = ['draft', 'in_review', 'approved', 'in_progress', 'done']
/** Fixed task board columns (D-03). `cancelled` is appended only when "Show cancelled" is on (D-34). */
export const TASK_COLUMNS: TaskStatus[] = ['todo', 'in_progress', 'in_review', 'done']

export const SPEC_STATUSES: SpecStatus[] = [...SPEC_COLUMNS, 'cancelled']
export const TASK_STATUSES: TaskStatus[] = [...TASK_COLUMNS, 'cancelled']
export const SPEC_TYPES: SpecType[] = ['functional', 'technical', 'bugfix']
export const PRIORITIES: ProjectPriority[] = ['critical', 'high', 'medium', 'low']

const MUTED: StatusVisual = {
  label: '',
  color: 'text-muted-foreground',
  bg: 'bg-muted border-border',
  hex: '#94a3b8',
}

export const SPEC_STATUS_CONFIG: Record<SpecStatus, StatusVisual> = {
  draft: { label: 'Draft', color: 'text-amber-600 dark:text-amber-400', bg: 'bg-amber-500/15 border-amber-500/30', hex: '#f59e0b' },
  in_review: { label: 'In review', color: 'text-sky-600 dark:text-sky-400', bg: 'bg-sky-500/15 border-sky-500/30', hex: '#0ea5e9' },
  approved: { label: 'Approved', color: 'text-violet-600 dark:text-violet-400', bg: 'bg-violet-500/15 border-violet-500/30', hex: '#8b5cf6' },
  in_progress: { label: 'In progress', color: 'text-blue-600 dark:text-blue-400', bg: 'bg-blue-500/15 border-blue-500/30', hex: '#3b82f6' },
  done: { label: 'Done', color: 'text-emerald-600 dark:text-emerald-400', bg: 'bg-emerald-500/15 border-emerald-500/30', hex: '#10b981' },
  cancelled: { ...MUTED, label: 'Cancelled' },
}

export const TASK_STATUS_CONFIG: Record<TaskStatus, StatusVisual> = {
  todo: { label: 'Todo', color: 'text-slate-600 dark:text-slate-300', bg: 'bg-slate-500/10 border-slate-500/25', hex: '#64748b' },
  in_progress: { label: 'In progress', color: 'text-blue-600 dark:text-blue-400', bg: 'bg-blue-500/15 border-blue-500/30', hex: '#3b82f6' },
  in_review: { label: 'In review', color: 'text-sky-600 dark:text-sky-400', bg: 'bg-sky-500/15 border-sky-500/30', hex: '#0ea5e9' },
  done: { label: 'Done', color: 'text-emerald-600 dark:text-emerald-400', bg: 'bg-emerald-500/15 border-emerald-500/30', hex: '#10b981' },
  cancelled: { ...MUTED, label: 'Cancelled' },
}

export const EPIC_STATUS_CONFIG: Record<EpicStatus, StatusVisual> = {
  planned: { label: 'Planned', color: 'text-slate-600 dark:text-slate-300', bg: 'bg-slate-500/10 border-slate-500/25', hex: '#64748b' },
  in_progress: { label: 'In progress', color: 'text-blue-600 dark:text-blue-400', bg: 'bg-blue-500/15 border-blue-500/30', hex: '#3b82f6' },
  done: { label: 'Done', color: 'text-emerald-600 dark:text-emerald-400', bg: 'bg-emerald-500/15 border-emerald-500/30', hex: '#10b981' },
  cancelled: { ...MUTED, label: 'Cancelled' },
}

export const PROJECT_STATUS_CONFIG: Record<ProjectStatus, StatusVisual> = {
  active: { label: 'Active', color: 'text-emerald-600 dark:text-emerald-400', bg: 'bg-emerald-500/15 border-emerald-500/30', hex: '#10b981' },
  archived: { ...MUTED, label: 'Archived' },
}

export const SPEC_TYPE_CONFIG: Record<SpecType, { label: string; className: string }> = {
  functional: { label: 'Functional', className: 'text-indigo-500 bg-indigo-500/10 border-indigo-500/30' },
  technical: { label: 'Technical', className: 'text-cyan-500 bg-cyan-500/10 border-cyan-500/30' },
  bugfix: { label: 'Bugfix', className: 'text-rose-500 bg-rose-500/10 border-rose-500/30' },
}

export const PRIORITY_LABELS: Record<ProjectPriority, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

/** Lower = more important (used for board ordering). */
export const PRIORITY_ORDER: Record<ProjectPriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
}

/** Board pages request the API maximum and paginate (§6). */
export const BOARD_PAGE_LIMIT = 200

/**
 * Page size of boards, lists and My Work (ALY-179): the first request asks for this many rows and the rest
 * loads on demand ("Load more"), so the first data never waits for the other pages of a large project.
 */
export const FIRST_PAGE_LIMIT = 100

/** Max specs listed per epic in the sidebar tree (R-10). */
export const NAV_SPECS_PER_GROUP = 20

/** Project key format (§6.1). */
export const PROJECT_KEY_REGEX = /^[A-Z][A-Z0-9]{1,9}$/

/** "All teams" option (the default) of the projects list team filter. */
export const ALL_TEAMS = 'all'

/** Known action origins (approvals / activity metadata). `migration`: Work Items → Projects data migration. */
export const ACTION_SOURCES: readonly ActionSource[] = ['web', 'mcp', 'migration']

/** True for a known action source. Unknown values must not be shown as "Web". */
export function isActionSource(value: unknown): value is ActionSource {
  return typeof value === 'string' && (ACTION_SOURCES as readonly string[]).includes(value)
}
