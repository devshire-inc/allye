/**
 * Friendly, actionable copy for known Projects API error codes (D-17: English only).
 * Known codes never show the raw backend string; unexpected errors get a generic message and are logged.
 */

import { isAxiosError } from 'axios'
import { Logger } from '@/services/logger.service'
import { extractProjectsError, type ProjectsErrorInfo } from './errors'
import { projectPath, specPath } from './routes'

export interface ProjectsErrorLink {
  label: string
  /** In-app path (router path, without the `/hq` basename). */
  path: string
}

export interface ProjectsErrorView {
  /** False for unexpected errors (generic copy, logged). */
  known: boolean
  code?: string
  status?: number
  title: string
  description?: string
  /** Items to fix (open items → lines, blocking tasks …), each with a link. */
  links?: ProjectsErrorLink[]
  /** Main follow-up action (e.g. "Edit content"). */
  action?: ProjectsErrorLink
  /** Field-level messages (VALIDATION_FAILED, name/key taken). */
  fields?: Record<string, string>
}

export interface ProjectsErrorContext {
  /** What the user tried to do, for the log (e.g. `spec.submit`). */
  operation?: string
  /**
   * Key of the project the entity belongs to (from the route / API payload). Never derived from the
   * entity key: migrated items keep their legacy keys (e.g. spec `OLD-12` inside project `APP`).
   */
  projectKey?: string
  /** Spec / task / epic key the request was about. */
  entityKey?: string
  /** Spec key of a task (from the task payload). Spec errors use `entityKey` when missing. */
  specKey?: string
}

export const GENERIC_ERROR_TITLE = 'Something went wrong.'
export const GENERIC_ERROR_DESCRIPTION = 'Please try again. If it keeps happening, reload the page.'

interface OpenItemDetail {
  type?: string
  anchor?: string
  line?: number
}

interface TaskRefDetail {
  key?: string
  title?: string
  status?: string
}

interface FieldDetail {
  field?: string
  messages?: string[]
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function humanizeField(field: string): string {
  const last = field.split('.').pop() ?? field
  return last.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

const NOT_FOUND: Record<string, string> = {
  PROJECT_NOT_FOUND: 'project',
  PROJECT_APP_NOT_FOUND: 'app',
  EPIC_NOT_FOUND: 'epic',
  SPEC_NOT_FOUND: 'spec',
  SPEC_VERSION_NOT_FOUND: 'spec version',
  TASK_NOT_FOUND: 'task',
  COMMENT_NOT_FOUND: 'comment',
}

const PLAN_LIMIT_TITLE = 'Plan limit reached.'

function wholeNumber(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(Math.trunc(value)) : undefined
}

/** What each counted limit is called and how to free a place. Storage has its own sentence. */
const PLAN_LIMITS: Record<string, { one: string; many: string; free: string }> = {
  max_pats: { one: 'personal access token', many: 'personal access tokens', free: 'Revoke a token you no longer use in Settings' },
  max_projects: { one: 'project', many: 'projects', free: 'Archive a project you no longer need' },
  max_teams: { one: 'team', many: 'teams', free: 'Delete a team you no longer need' },
  max_members: { one: 'member', many: 'members', free: 'Remove a member or a pending invitation' },
  max_memories: { one: 'memory', many: 'memories', free: 'Delete a memory you no longer need' },
  max_skills: { one: 'skill', many: 'skills', free: 'Move a skill you no longer need to the trash' },
  max_kb_pages: { one: 'knowledge base page', many: 'knowledge base pages', free: 'Move a page you no longer need to the trash' },
}

/** ALY-239.4, ALY-343.1 (D-24): the final sentence per plan-limit feature; numbers come from details, MB for storage. */
function planLimitSentence(details: Record<string, unknown>): string {
  const feature = typeof details.feature === 'string' ? details.feature : ''
  const limit = wholeNumber(details.limit)
  const current = wholeNumber(details.current)
  const requested = wholeNumber(details.requested)
  if (feature === 'storage_mb') {
    return `Storage is full${limit && current ? `: used ${current} of ${limit} MB` : ''}. Delete attachments you no longer need, then try again.`
  }
  if (!Object.hasOwn(PLAN_LIMITS, feature)) {
    return limit && current
      ? `You have reached a limit of your plan (${current} of ${limit}). Free up some room, then try again.`
      : 'You have reached a limit of your plan. Free up some room, then try again.'
  }
  const { one, many, free } = PLAN_LIMITS[feature]
  const what = limit ? `${limit} ${limit === '1' ? one : many}` : `${many} on your plan`
  // The token sentence names the limit only (ALY-239.4).
  const use =
    feature !== 'max_pats' && limit && current ? ` (${current} in use${requested ? `, ${requested} more asked` : ''})` : ''
  return `You have reached the limit of ${what}${use}. ${free}, then try again.`
}

/** Builds the UI copy for an error. Pure: logging happens in `reportUnexpectedProjectsError`. */
export function describeProjectsError(error: unknown, ctx: ProjectsErrorContext = {}): ProjectsErrorView {
  const info: ProjectsErrorInfo = extractProjectsError(error)
  const details = (typeof info.details === 'object' && info.details !== null && !Array.isArray(info.details) ? info.details : {}) as Record<string, unknown>
  const entityKey = ctx.entityKey
  const projectKey = ctx.projectKey
  const specKey = ctx.specKey ?? entityKey
  const base = { known: true, code: info.code, status: info.status }
  const specLink = (anchor?: string): string | undefined =>
    projectKey && specKey ? specPath(projectKey, specKey, anchor) : undefined
  const taskLink = (key: string): string | undefined =>
    projectKey ? projectPath(projectKey, 'tasks', { task: key }) : undefined

  // PLAN_LIMIT_REACHED is not in ProjectsErrorCode (types file is outside ALY-239.4); compare as a string.
  switch (info.code as string | undefined) {
    case 'SPEC_EMPTY_CONTENT': {
      const path = projectKey && specKey ? `${specPath(projectKey, specKey)}?edit=1` : undefined
      return {
        ...base,
        title: 'This spec has no content yet. Write it before sending for review.',
        action: path ? { label: 'Edit content', path } : undefined,
      }
    }
    case 'SPEC_HAS_OPEN_ITEMS': {
      let clarification = 0
      const links = asArray<OpenItemDetail>(details.open_items).map((item) => {
        if (item.type === 'question' && item.anchor) {
          return { label: `${item.anchor} (line ${item.line})`, path: specLink(item.anchor) ?? '' }
        }
        clarification += 1
        return {
          label: `[NEEDS CLARIFICATION] (line ${item.line})`,
          path: specLink(`clarification-${clarification}`) ?? '',
        }
      })
      return {
        ...base,
        title: 'Resolve the open items before sending this spec for review.',
        description: 'Answer each question (mark it "(resolved)") and remove every [NEEDS CLARIFICATION]:',
        links: links.filter((l) => l.path),
      }
    }
    case 'SPEC_INVALID_TRANSITION':
      return {
        ...base,
        title: "This action isn't available for the spec right now.",
        description: 'Its status may have changed. Reload to see the actions you can take.',
      }
    case 'SPEC_READ_ONLY':
      return { ...base, title: 'Done and cancelled specs are read-only.', description: 'Reopen the spec to change it.' }
    case 'SPEC_VERSION_CONFLICT':
      return {
        ...base,
        title: 'Someone else changed this spec while you were editing.',
        description: 'Copy your changes, reload the page and apply them again.',
      }
    case 'SPEC_ALREADY_APPROVED':
      return { ...base, title: 'You already approved this version.' }
    case 'SPEC_APPROVAL_NOT_FOUND':
      return { ...base, title: 'You have no approval on this version to remove.' }
    case 'SPEC_NOT_ACCEPTING_TASKS':
      return {
        ...base,
        title: 'This spec no longer accepts new tasks.',
        description: 'Tasks can be added to specs in Draft, In review, Approved or In progress.',
      }
    case 'SPEC_CHANGE_NOTE_REQUIRED':
      return {
        ...base,
        title: 'Add a change note.',
        description: 'Specs in progress need a short note explaining each content change.',
        fields: { change_note: 'A change note is required while the spec is in progress.' },
      }
    case 'SPEC_DUPLICATE_ANCHOR': {
      const anchors = asArray<string>(details.anchors ?? details.duplicates)
      return {
        ...base,
        title: 'Each anchor must be unique.',
        description: anchors.length
          ? `These anchors appear more than once: ${anchors.join(', ')}. Renumber the duplicates.`
          : 'An anchor appears more than once. Renumber the duplicates.',
      }
    }
    case 'TASK_BLOCKED': {
      const blockers = asArray<TaskRefDetail>(details.blocked_by)
      return {
        ...base,
        title: "This task can't start yet: it depends on unfinished tasks.",
        description: 'Finish or cancel these tasks first:',
        links: blockers
          .filter((b) => b.key)
          .map((b) => ({
            label: `${b.key}${b.title ? ` · ${b.title}` : ''}${b.status ? ` (${b.status.replace('_', ' ')})` : ''}`,
            path: taskLink(b.key as string) ?? '',
          }))
          .filter((l) => l.path),
      }
    }
    case 'TASK_SPEC_NOT_STARTABLE': {
      const key = (details.spec_key as string | undefined) ?? ctx.specKey
      const path = projectKey && key ? specPath(projectKey, key) : undefined
      return {
        ...base,
        title: key ? `Spec ${key} must be approved before its tasks can start.` : 'The spec must be approved before its tasks can start.',
        action: path ? { label: 'Open spec', path } : undefined,
      }
    }
    case 'TASK_INVALID_TRANSITION':
      return {
        ...base,
        title: "This move isn't allowed.",
        description: 'Tasks go Todo → In progress → In review → Done. Reload if the task changed meanwhile.',
      }
    case 'TASK_READ_ONLY':
      return {
        ...base,
        title: 'Done and cancelled tasks are read-only.',
        description: 'Only the branch and pull request can change. Reopen the task to edit the rest.',
      }
    case 'TASK_INVALID_REFS': {
      const invalid = asArray<string>(details.invalid ?? details.refs)
      return {
        ...base,
        title: "Some references don't exist in the spec.",
        description: invalid.length
          ? `Unknown anchors: ${invalid.join(', ')}. Pick anchors listed in the spec.`
          : 'Pick anchors listed in the spec.',
        fields: { refs: 'Pick anchors that exist in the spec.' },
      }
    }
    case 'DEPENDENCY_CYCLE':
      return {
        ...base,
        title: 'That dependency would create a cycle.',
        description: 'Pick an item that does not (directly or indirectly) depend on this one.',
      }
    case 'DEPENDENCY_CROSS_PROJECT':
      return { ...base, title: 'Dependencies must be in the same project.' }
    case 'USER_NOT_TEAM_MEMBER':
      return {
        ...base,
        title: "That person isn't a member of this project's team.",
        description: 'Pick a team member, or ask an admin to add them to the team.',
      }
    case 'PROJECT_KEY_TAKEN':
      return { ...base, title: 'That project key is already in use.', fields: { key: 'This key is already in use. Pick another one.' } }
    case 'PROJECT_NAME_TAKEN':
      return { ...base, title: 'A project with that name already exists.', fields: { name: 'This name is already in use.' } }
    case 'PROJECT_APP_NAME_TAKEN':
      return { ...base, title: 'An app with that name already exists in this project.', fields: { name: 'This name is already in use in this project.' } }
    case 'PROJECT_ARCHIVED':
      return {
        ...base,
        title: 'This project is archived.',
        description: 'Unarchive it in Settings to make changes.',
        action: projectKey ? { label: 'Open settings', path: projectPath(projectKey, 'settings') } : undefined,
      }
    case 'PROJECT_APP_ARCHIVED':
      return { ...base, title: 'That app is archived.', description: 'Pick an active app, or unarchive it in project Settings.' }
    case 'EPIC_CANCELLED':
      return { ...base, title: 'That epic is cancelled.', description: 'Pick another epic, or reopen it first.' }
    case 'EPIC_INVALID_TRANSITION':
      return { ...base, title: "The epic can't change to that status right now.", description: 'Reload to see its current status.' }
    case 'TEAM_SELECTION_REQUIRED':
      return { ...base, title: 'Select a team first.', fields: { team_id: 'Select a team.' } }
    case 'BULK_INVALID':
      return { ...base, title: 'Some items in the request are invalid.', description: 'Check the highlighted items and try again.' }
    case 'COMMENT_NOT_ROOT':
      return { ...base, title: 'Only a thread can be resolved, not a single reply.' }
    case 'VALIDATION_FAILED': {
      const fields: Record<string, string> = {}
      asArray<FieldDetail>(details.fields).forEach((f) => {
        if (f.field) fields[f.field] = f.messages?.[0] ?? 'Invalid value'
      })
      const lines = Object.entries(fields).map(([field, message]) => `${humanizeField(field)}: ${message}`)
      return {
        ...base,
        title: 'Some fields need your attention.',
        description: lines.length ? lines.join('\n') : 'Check the form and try again.',
        fields,
      }
    }
    case 'PLAN_LIMIT_REACHED':
      return {
        ...base,
        title: PLAN_LIMIT_TITLE,
        description: planLimitSentence(details),
        action: { label: 'Plan and usage', path: '/settings?tab=plan' },
      }
    case 'MISSING_PERMISSION': {
      const required = asArray<string>(details.required)
      return {
        ...base,
        title: "You don't have permission to do this.",
        description: required.length
          ? `It needs ${required.join(' or ')}. Ask a workspace admin for access.`
          : 'Ask a workspace admin for access.',
      }
    }
    case 'FORBIDDEN_TEAM':
      return {
        ...base,
        title: 'This belongs to another team.',
        description: 'Switch to that team in the sidebar, or ask an admin to give you access.',
      }
    default:
      break
  }

  if (info.code && NOT_FOUND[info.code]) {
    return {
      ...base,
      title: `This ${NOT_FOUND[info.code]} no longer exists, or you don't have access to it.`,
      description: 'Reload the page to see the latest data.',
    }
  }

  if (isAxiosError(error) && !error.response) {
    return {
      known: true,
      title: "Can't reach the server.",
      description: 'Check your connection and try again.',
    }
  }
  if (info.status === 401) {
    return { known: true, status: 401, title: 'Your session has expired.', description: 'Sign in again to continue.' }
  }
  if (info.status === 403) {
    return { known: true, status: 403, title: "You don't have permission to do this.", description: 'Ask a workspace admin for access.' }
  }
  if (info.status === 429) {
    return { known: true, status: 429, title: 'Too many requests.', description: 'Wait a moment and try again.' }
  }

  return { known: false, code: info.code, status: info.status, title: GENERIC_ERROR_TITLE, description: GENERIC_ERROR_DESCRIPTION }
}

/** Logs unexpected errors with context (the app's structured `Logger`). Known codes are not logged. */
export function reportUnexpectedProjectsError(error: unknown, view: ProjectsErrorView, ctx: ProjectsErrorContext = {}): void {
  if (view.known) return
  const response = isAxiosError(error) ? error.response : undefined
  Logger.error('[projects] unexpected error', error, {
    operation: ctx.operation,
    projectKey: ctx.projectKey,
    entityKey: ctx.entityKey,
    status: response?.status,
    code: view.code,
    url: isAxiosError(error) ? error.config?.url : undefined,
    method: isAxiosError(error) ? error.config?.method : undefined,
    requestId: (response?.headers as Record<string, string> | undefined)?.['x-request-id'],
  })
}
