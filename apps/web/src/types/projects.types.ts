/**
 * Projects module (Project → Epic → Spec → Task) — API contract types.
 *
 * Literal mirror of the contract of `apps/api` (D-25). snake_case, exactly as the API sends it. If the contract changes, only this file changes.
 */

import type { PriorityKey } from '@/types/shared.types'

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export type SpecType = 'functional' | 'technical' | 'bugfix'
export type SpecStatus = 'draft' | 'in_review' | 'approved' | 'in_progress' | 'done' | 'cancelled'
export type TaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled'
export type EpicStatus = 'planned' | 'in_progress' | 'done' | 'cancelled'
export type ProjectStatus = 'active' | 'archived'
/** Reuses the existing WorkPriority enum (`critical | high | medium | low`). */
export type ProjectPriority = PriorityKey
export type SpecAnchorKind = 'BR' | 'AC' | 'D' | 'NFR' | 'Q'
/** Origin of an action. `migration`: created by the Work Items → Projects data migration. */
export type ActionSource = 'web' | 'mcp' | 'migration'

/** Spec transition actions — API route names (with hyphen), §6.3. */
export type SpecAction = 'submit' | 'back-to-draft' | 'approve' | 'remove-approval' | 'cancel' | 'reopen'
/** Task transition actions — API route names, §6.4. */
export type TaskAction = 'start' | 'stop' | 'submit' | 'request-changes' | 'complete' | 'cancel' | 'reopen'

// ---------------------------------------------------------------------------
// Common
// ---------------------------------------------------------------------------

export interface UserRef {
  id: string
  name: string
}

export interface Pagination {
  limit: number
  offset: number
  total: number
}

export interface Paginated<T> {
  items: T[]
  pagination: Pagination
}

export interface PaginationQuery {
  limit?: number
  offset?: number
}

/** §6.7 — single list of domain error codes. */
export type ProjectsErrorCode =
  // 404
  | 'PROJECT_NOT_FOUND'
  | 'PROJECT_APP_NOT_FOUND'
  | 'EPIC_NOT_FOUND'
  | 'SPEC_NOT_FOUND'
  | 'SPEC_VERSION_NOT_FOUND'
  | 'TASK_NOT_FOUND'
  | 'COMMENT_NOT_FOUND'
  // 409
  | 'PROJECT_KEY_TAKEN'
  | 'PROJECT_NAME_TAKEN'
  | 'PROJECT_APP_NAME_TAKEN'
  | 'PROJECT_ARCHIVED'
  | 'EPIC_INVALID_TRANSITION'
  | 'SPEC_INVALID_TRANSITION'
  | 'SPEC_READ_ONLY'
  | 'SPEC_VERSION_CONFLICT'
  | 'SPEC_ALREADY_APPROVED'
  | 'SPEC_APPROVAL_NOT_FOUND'
  | 'SPEC_NOT_ACCEPTING_TASKS'
  | 'TASK_INVALID_TRANSITION'
  | 'TASK_READ_ONLY'
  // 422
  | 'TEAM_SELECTION_REQUIRED'
  | 'PROJECT_APP_ARCHIVED'
  | 'EPIC_CANCELLED'
  | 'SPEC_HAS_OPEN_ITEMS'
  | 'SPEC_EMPTY_CONTENT'
  | 'SPEC_CHANGE_NOTE_REQUIRED'
  | 'SPEC_DUPLICATE_ANCHOR'
  | 'TASK_BLOCKED'
  | 'TASK_SPEC_NOT_STARTABLE'
  | 'TASK_INVALID_REFS'
  | 'DEPENDENCY_CYCLE'
  | 'DEPENDENCY_CROSS_PROJECT'
  | 'USER_NOT_TEAM_MEMBER'
  | 'BULK_INVALID'
  | 'COMMENT_NOT_ROOT'
  // Platform (global API filter)
  | 'VALIDATION_FAILED'
  | 'MISSING_PERMISSION'
  | 'FORBIDDEN_TEAM'

/** Error body `{ code, message, details? }` delivered in `error.message` (§6). */
export interface ApiError {
  code: ProjectsErrorCode
  message: string
  details?: Record<string, unknown>
}

/** D-29: informative only, never blocking. */
export interface Warnings {
  /** Omitted by the API when there is nothing to warn about. */
  uncovered_acs?: string[]
}

// ---------------------------------------------------------------------------
// §6.1 Projects
// ---------------------------------------------------------------------------

export interface ProjectSummary {
  id: string
  key: string
  name: string
  description: string | null
  status: ProjectStatus
  team: { id: string; name: string }
  /** Non-cancelled specs: the "Y" in "X/Y done". */
  specs_count: number
  /** All specs, cancelled included. */
  specs_total: number
  specs_done: number
  specs_done_percent: number
  tasks_total: number
  tasks_done: number
  created_at: string
  updated_at: string
}

export interface ProjectApp {
  id: string
  project_id: string
  name: string
  repository_url: string | null
  default_branch: string | null
  description: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
}

/** ProjectSummary + apps (archived included) + created_by. */
export interface Project extends ProjectSummary {
  apps: ProjectApp[]
  created_by: string
}

export interface EpicProgress {
  done: number
  total: number
  percent: number
}

export interface ProjectOverview {
  /** Every spec, cancelled included (kept for compatibility). */
  specs_total: number
  /** Non-cancelled specs (the "Total specs" shown everywhere); older APIs omit it. */
  specs_count?: number
  specs_cancelled?: number
  specs_by_status: Record<SpecStatus, number>
  specs_done_percent: number
  velocity_specs_per_week: number
  avg_approved_to_done_days: number | null
  tasks_by_status: Record<TaskStatus, number>
  epics: OverviewEpic[]
}

/** An epic row of the overview. Ordering fields are optional: older APIs omit them (list order is then kept). */
export interface OverviewEpic {
  id: string
  key: string
  title: string
  status: EpicStatus
  progress: EpicProgress
  position?: number | null
  created_at?: string
  updated_at?: string
  completed_at?: string | null
  cancelled_at?: string | null
}

export interface TaskGraphNode {
  id: string
  key: string
  title: string
  status: TaskStatus
  priority: ProjectPriority
  spec_id: string
  spec_key: string
  assignee_id: string | null
  blocked: boolean
}

/** `from` (dependency) must finish before `to` (dependent). */
export interface TaskGraphEdge {
  from: string
  to: string
}

export interface TaskGraph {
  nodes: TaskGraphNode[]
  edges: TaskGraphEdge[]
}

export interface ProjectFilterDto extends PaginationQuery {
  team_id?: string
  status?: ProjectStatus
  q?: string
}

export interface CreateProjectDto {
  team_id?: string
  name: string
  key: string
  description?: string
}

export interface UpdateProjectDto {
  name?: string
  description?: string
}

export interface ProjectAppFilterDto {
  include_archived?: boolean
}

export interface CreateProjectAppDto {
  name: string
  repository_url?: string
  default_branch?: string
  description?: string
}

export type UpdateProjectAppDto = Partial<CreateProjectAppDto>

export interface TaskGraphFilterDto {
  spec_id?: string
  epic_id?: string
  include_done?: boolean
  /** API F3 clarification: default false. */
  include_cancelled?: boolean
}

// ---------------------------------------------------------------------------
// §6.2 Epics
// ---------------------------------------------------------------------------

export interface Epic {
  id: string
  project_id: string
  key: string
  title: string
  description: string | null
  status: EpicStatus
  position: number
  progress: EpicProgress
  created_by: string
  created_at: string
  updated_at: string
  cancelled_at: string | null
}

export interface EpicDetail extends Epic {
  specs: SpecSummary[]
}

export interface EpicCancelResult {
  epic: Epic
  warnings: { open_specs: { key: string; title: string; status: SpecStatus }[] }
}

export interface EpicFilterDto extends PaginationQuery {
  project_id: string
  status?: EpicStatus
}

export interface CreateEpicDto {
  project_id: string
  title: string
  description?: string
  position?: number
}

export interface UpdateEpicDto {
  title?: string
  description?: string
  position?: number
}

export interface EpicReasonDto {
  reason?: string
}

// ---------------------------------------------------------------------------
// §6.3 Specs
// ---------------------------------------------------------------------------

export interface SpecRef {
  id: string
  key: string
  title: string
  status: SpecStatus
}

export interface SpecTaskStats {
  total: number
  done: number
  cancelled: number
}

/**
 * Board / list counters per spec (round 2 API). Absent on older APIs: the UI renders nothing for them.
 * `open_items` = open questions + [NEEDS CLARIFICATION] markers; `comments_open` = unresolved threads.
 */
export interface SpecListStats {
  ac_total: number
  ac_covered: number
  open_items: number
  comments_open: number
  tasks_total: number
  tasks_done: number
  /** Content isn't blank (round 3 API). Absent on older APIs: the board fetches the detail instead. */
  has_content?: boolean
}

export interface SpecSummary {
  id: string
  key: string
  project_id: string
  epic: { id: string; key: string; title: string } | null
  title: string
  type: SpecType
  status: SpecStatus
  priority: ProjectPriority
  owner: UserRef
  tags: string[]
  apps: { id: string; name: string; archived: boolean }[]
  current_version: number
  approvals_on_current: number
  task_stats: SpecTaskStats
  updated_at: string
  created_at?: string
  last_activity_at?: string
  /** List items only (`GET /specs`); omitted by older APIs. */
  stats?: SpecListStats
}

export interface SpecApproval {
  id: string
  user: UserRef
  version: number
  is_current_version: boolean
  comment: string | null
  source: ActionSource
  self_approval: boolean
  created_at: string
}

export interface OpenItem {
  type: 'question' | 'needs_clarification'
  anchor?: string
  line: number
}

export interface SpecDependencies {
  depends_on: SpecRef[]
  consumers: SpecRef[]
}

export interface SpecDetail extends SpecSummary {
  content: string
  submitted_at: string | null
  approved_at: string | null
  started_at: string | null
  done_at: string | null
  cancelled_at: string | null
  created_by: string
  created_at: string
  reviewers: UserRef[]
  approvals: SpecApproval[]
  open_items: OpenItem[]
  dependencies: SpecDependencies
  warnings: Warnings
}

export interface SpecTransitionResult {
  spec: SpecDetail
  transition: { action: SpecAction; from: SpecStatus; to: SpecStatus }
  previous_status: SpecStatus
  warnings: Warnings
  approval?: SpecApproval
}

export interface SpecVersionSummary {
  version: number
  title: string
  change_note: string | null
  created_by: UserRef
  created_at: string
  approvals_count: number
  is_current: boolean
}

export interface SpecVersion {
  version: number
  title: string
  content: string
  change_note: string | null
  created_by: UserRef
  created_at: string
  is_current: boolean
}

export interface SpecDiffLine {
  type: 'context' | 'add' | 'del'
  text: string
}

export interface SpecDiffHunk {
  old_start: number
  old_lines: number
  new_start: number
  new_lines: number
  lines: SpecDiffLine[]
}

export interface SpecDiff {
  from: number
  to: number
  title_changed: boolean
  title?: { from: string; to: string }
  hunks: SpecDiffHunk[]
  stats: { additions: number; deletions: number }
}

export interface SpecReviewer {
  user: { id: string; name: string; email: string }
  added_by: string
  created_at: string
  has_approved_current: boolean
}

export interface SpecAnchor {
  anchor: string
  kind: SpecAnchorKind
  text: string
  deprecated: boolean
  version: number
  referenced_by: string[]
  /** `[Q-NN] (resolved) …`: answered question, not an open item. */
  resolved?: boolean
}

export interface SpecCoverage {
  covered: { anchor: string; text: string; task_keys: string[] }[]
  uncovered: { anchor: string; text: string }[]
  tasks_without_refs: { id: string; key: string; title: string }[]
  deprecated_refs: { task_key: string; anchor: string }[]
}

export interface SpecFilterDto extends PaginationQuery {
  project_id?: string
  /** UUID, key or `none`. */
  epic_id?: string
  /** csv; when set, include_done/include_cancelled are ignored by the API. */
  status?: string
  include_done?: boolean
  include_cancelled?: boolean
  type?: string
  /** UUID or `me`. */
  owner_id?: string
  app_id?: string
  q?: string
  stale_days?: number
  /** Active team, added by the hooks unless addressed by project/epic (ALY-156). */
  team_id?: string
  /** `priority|key|title|status|updated_at|created_at`, `-` prefix = descending. */
  sort?: string
}

export interface CreateSpecDto {
  project_id: string
  epic_id?: string
  title: string
  type?: SpecType
  priority?: ProjectPriority
  owner_id?: string
  content?: string
  tags?: string[]
  app_ids?: string[]
  reviewer_ids?: string[]
}

export interface UpdateSpecDto {
  title?: string
  content?: string
  change_note?: string
  base_version?: number
  priority?: ProjectPriority
  type?: SpecType
  epic_id?: string | null
  tags?: string[]
  app_ids?: string[]
  owner_id?: string
}

export interface ApproveSpecDto {
  comment?: string
  version?: number
}

export interface SpecReasonDto {
  reason?: string
}

// ---------------------------------------------------------------------------
// §6.4 Tasks
// ---------------------------------------------------------------------------

export interface TaskRef {
  id: string
  key: string
  title: string
  status: TaskStatus
}

export interface Task {
  id: string
  key: string
  project_id: string
  spec: { id: string; key: string; title: string; status: SpecStatus }
  title: string
  status: TaskStatus
  priority: ProjectPriority
  assignee: UserRef | null
  refs: string[]
  files: string[]
  verify: string | null
  notes: string | null
  position: number
  branch_name: string | null
  pr_url: string | null
  blocked: boolean
  blocked_by: { key: string; status: TaskStatus }[]
  started_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
}

export interface TaskDetail extends Task {
  depends_on: TaskRef[]
  blocks: TaskRef[]
  refs_detail: { anchor: string; text: string; deprecated: boolean }[]
}

export interface TaskTransitionResult {
  task: TaskDetail
  transition: { action: TaskAction; from: TaskStatus; to: TaskStatus }
  spec_transition?: { key: string; from: SpecStatus; to: SpecStatus }
  epic_transition?: { key: string; from: EpicStatus; to: EpicStatus }
  warnings: Warnings
  /** `complete` / `cancel`: dependents that became ready to start (omitted or empty when none). */
  unblocked?: { id: string; key: string; title: string }[]
}

export interface TaskDependencies {
  depends_on: TaskRef[]
  blocks: TaskRef[]
}

export interface TaskFilterDto extends PaginationQuery {
  project_id?: string
  spec_id?: string
  epic_id?: string
  /** csv; when set, include_done/include_cancelled are ignored by the API. */
  status?: string
  include_done?: boolean
  include_cancelled?: boolean
  assignee_id?: string
  mine?: boolean
  blocked?: boolean
  /** csv of priorities (`critical,high`). */
  priority?: string
  /** `priority|key|title|status|updated_at|created_at`, `-` prefix = descending. */
  sort?: string
  /** Active team, added by the hooks unless addressed by project/spec/epic (ALY-156). */
  team_id?: string
}

/** `GET /tasks/next` filters (assignee `me` = assigned to me or unassigned). */
export interface TaskNextFilterDto {
  project_id?: string
  spec_id?: string
  assignee_id?: string
  /** Active team (ALY-156). */
  team_id?: string
}

/** `GET /tasks/next`: next ready task (todo, spec approved / in progress, not blocked). */
export interface TaskNextResponse {
  task: TaskDetail | null
  reason?: 'no_ready_tasks'
}

export interface CreateTaskDto {
  spec_id: string
  title: string
  refs?: string[]
  files?: string[]
  verify?: string
  notes?: string
  priority?: ProjectPriority
  assignee_id?: string
  position?: number
  depends_on_task_ids?: string[]
}

export interface UpdateTaskDto {
  title?: string
  refs?: string[]
  files?: string[]
  verify?: string
  notes?: string
  priority?: ProjectPriority
  assignee_id?: string | null
  position?: number
  branch_name?: string
  pr_url?: string
}

export interface BulkTaskItem {
  temp_id: string
  title: string
  refs?: string[]
  files?: string[]
  verify?: string
  notes?: string
  priority?: ProjectPriority
  assignee_id?: string
  position?: number
  depends_on_temp_ids?: string[]
  depends_on_task_ids?: string[]
}

export interface BulkCreateTasksDto {
  tasks: BulkTaskItem[]
}

export interface BulkCreateTasksResult {
  created: Task[]
  existing: Task[]
  temp_id_map: Record<string, string>
  coverage: SpecCoverage
  warnings: Warnings
}

/** `POST /tasks/bulk-update`: either field changes or one transition for every task. */
export type BulkUpdateTasksDto =
  | { task_ids: string[]; set: { assignee_id?: string | null; priority?: ProjectPriority }; transition?: never }
  | { task_ids: string[]; transition: TaskAction; set?: never }

export interface BulkUpdateTaskResult {
  /** The id / key sent in `task_ids`. */
  ref: string
  /** Null when the task was not found (`TASK_NOT_FOUND`). */
  id: string | null
  key: string | null
  ok: boolean
  task?: Task
  error?: ApiError
}

export interface BulkUpdateTasksResult {
  results: BulkUpdateTaskResult[]
}

export interface TaskCommentDto {
  comment?: string
}

// ---------------------------------------------------------------------------
// §6.6 SSE
// ---------------------------------------------------------------------------

export const PROJECTS_SSE_EVENTS = [
  'project.created',
  'project.updated',
  'project.archived',
  'project.unarchived',
  'project_app.changed',
  'epic.created',
  'epic.updated',
  'epic.status_changed',
  'spec.created',
  'spec.updated',
  'spec.version_created',
  'spec.status_changed',
  'spec.approval_changed',
  'task.created',
  'task.bulk_created',
  'task.updated',
  'task.status_changed',
  'task.dependencies_changed',
] as const

export type ProjectsSseEvent = (typeof PROJECTS_SSE_EVENTS)[number]

/** Common payload `{ id, key, project_id, epic_id?, spec_id?, from?, to?, action?, automatic?, user_id, source }`. */
export interface ProjectsSsePayload {
  id: string
  key?: string
  project_id: string
  epic_id?: string | null
  spec_id?: string | null
  from?: string
  to?: string
  action?: string
  automatic?: boolean
  user_id?: string
  source?: ActionSource
  fields?: string[]
  version?: number
  highlight?: boolean
  self_approval?: boolean
}
