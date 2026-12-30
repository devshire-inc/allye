/**
 * Projects permissions (D-12, D-13, D-14). Pure helpers — no role rules (owner/author/assignee are informative only).
 */

export const PROJECTS_MODULE = 'projects'

export type ProjectsPermissionAction = 'select' | 'insert' | 'update' | 'delete' | 'manage'

export function projectsPermission(action: ProjectsPermissionAction): string {
  return `${PROJECTS_MODULE}:${action}`
}

export interface ProjectAccessInput {
  permissions: string[]
  /** Teams the current user belongs to. */
  userTeamIds: string[]
  /** Team of the project being acted on (undefined → current team / creation without a project). */
  projectTeamId?: string | null
}

export interface ProjectAccess {
  canRead: boolean
  canCreate: boolean
  canUpdate: boolean
  canManage: boolean
}

/**
 * Write rule: `can(projects, action) && (project team ∈ user teams || projects:manage)`.
 * Reads are cross-team (`projects` is a SHARED_MODULE).
 */
export function canWriteProject(
  input: ProjectAccessInput,
  action: Extract<ProjectsPermissionAction, 'insert' | 'update'>,
): boolean {
  const has = (a: ProjectsPermissionAction) => input.permissions.includes(projectsPermission(a))
  if (!has(action)) return false
  if (!input.projectTeamId) return true
  return input.userTeamIds.includes(input.projectTeamId) || has('manage')
}

export function resolveProjectAccess(input: ProjectAccessInput): ProjectAccess {
  return {
    canRead: input.permissions.includes(projectsPermission('select')),
    canCreate: canWriteProject(input, 'insert'),
    canUpdate: canWriteProject(input, 'update'),
    canManage: input.permissions.includes(projectsPermission('manage')),
  }
}
