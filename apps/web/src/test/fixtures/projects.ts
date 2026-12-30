import type {
  Epic,
  Project,
  ProjectOverview,
  ProjectSummary,
  SpecDetail,
  SpecSummary,
  Task,
  TaskDetail,
} from '@/types/projects.types'

export function makeProjectSummary(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'p1',
    key: 'ALY',
    name: 'Allye Platform',
    description: 'Core platform',
    status: 'active',
    team: { id: 't1', name: 'Core' },
    specs_count: 4,
    specs_total: 5,
    specs_done: 1,
    specs_done_percent: 25,
    tasks_total: 10,
    tasks_done: 3,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-02T00:00:00Z',
    ...overrides,
  }
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    ...makeProjectSummary(),
    apps: [
      {
        id: 'app1',
        project_id: 'p1',
        name: 'web',
        repository_url: null,
        default_branch: 'main',
        description: null,
        archived_at: null,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'app2',
        project_id: 'p1',
        name: 'legacy',
        repository_url: null,
        default_branch: null,
        description: null,
        archived_at: '2026-09-10T00:00:00Z',
        created_at: '',
        updated_at: '',
      },
    ],
    created_by: 'u1',
    ...overrides,
  }
}

export function makeEpic(overrides: Partial<Epic> = {}): Epic {
  return {
    id: 'e1',
    project_id: 'p1',
    key: 'ALY-E1',
    title: 'Authentication',
    description: null,
    status: 'in_progress',
    position: 0,
    progress: { done: 1, total: 2, percent: 50 },
    created_by: 'u1',
    created_at: '',
    updated_at: '',
    cancelled_at: null,
    ...overrides,
  }
}

export function makeSpec(overrides: Partial<SpecSummary> = {}): SpecSummary {
  return {
    id: 's1',
    key: 'ALY-1',
    project_id: 'p1',
    epic: null,
    title: 'Login with magic link',
    type: 'functional',
    status: 'draft',
    priority: 'medium',
    owner: { id: 'u1', name: 'Ana' },
    tags: [],
    apps: [],
    current_version: 1,
    approvals_on_current: 0,
    task_stats: { total: 0, done: 0, cancelled: 0 },
    updated_at: '',
    ...overrides,
  }
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    key: 'ALY-1.1',
    project_id: 'p1',
    spec: { id: 's1', key: 'ALY-1', title: 'Login', status: 'approved' },
    title: 'Create endpoint',
    status: 'todo',
    priority: 'medium',
    assignee: null,
    refs: ['AC-01'],
    files: [],
    verify: null,
    notes: null,
    position: 0,
    branch_name: null,
    pr_url: null,
    blocked: false,
    blocked_by: [],
    started_at: null,
    completed_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  }
}

export function makeOverview(overrides: Partial<ProjectOverview> = {}): ProjectOverview {
  return {
    specs_total: 4,
    specs_by_status: { draft: 1, in_review: 1, approved: 0, in_progress: 1, done: 1, cancelled: 0 },
    specs_done_percent: 25,
    velocity_specs_per_week: 1.5,
    avg_approved_to_done_days: null,
    tasks_by_status: { todo: 3, in_progress: 2, in_review: 1, done: 3, cancelled: 1 },
    epics: [{ id: 'e1', key: 'ALY-E1', title: 'Authentication', status: 'in_progress', progress: { done: 1, total: 2, percent: 50 } }],
    ...overrides,
  }
}

export const ALL_PROJECT_PERMS = ['projects:select', 'projects:insert', 'projects:update']

export const SPEC_CONTENT = [
  '# Login',
  '',
  '## Acceptance criteria',
  '',
  '- [AC-01] WHEN the link is valid THE SYSTEM SHALL sign in.',
  '- [AC-02] WHEN the link expired THE SYSTEM SHALL show an error.',
  '',
  '```mermaid',
  'graph TD',
  '  A --> B',
  '```',
  '',
].join('\n')

export function makeSpecDetail(overrides: Partial<SpecDetail> = {}): SpecDetail {
  return {
    ...makeSpec(),
    content: SPEC_CONTENT,
    submitted_at: null,
    approved_at: null,
    started_at: null,
    done_at: null,
    cancelled_at: null,
    created_by: 'u1',
    created_at: '2026-09-01T00:00:00Z',
    reviewers: [],
    approvals: [],
    open_items: [],
    dependencies: { depends_on: [], consumers: [] },
    warnings: { uncovered_acs: [] },
    ...overrides,
  }
}

export function makeTaskDetail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    ...makeTask(),
    depends_on: [],
    blocks: [],
    refs_detail: [{ anchor: 'AC-01', text: 'WHEN the link is valid', deprecated: false }],
    ...overrides,
  }
}
