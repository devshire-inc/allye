/**
 * Projects feature strings (D-17: English only, no i18n library).
 */

import type { SpecAction, TaskAction } from '@/types/projects.types'

export const PROJECTS_LABELS = {
  module: 'Projects',
  newProject: 'New project',
  newEpic: 'New epic',
  newSpec: 'New spec',
  noEpic: 'No epic',
  showDone: 'Show done',
  showCancelled: 'Show cancelled',
  archive: 'Archive',
  unarchive: 'Unarchive',
  archiveProjectTitle: 'Archive project?',
  archiveProjectDescription:
    'Archived projects are hidden from the sidebar and the default list. Nothing is deleted; you can unarchive it at any time.',
  unarchiveProjectTitle: 'Unarchive project?',
  unarchiveProjectDescription: 'The project becomes active again and shows up in the sidebar.',
  noAccess: "You don't have access to Projects.",
  projectNotFound: 'Project not found',
  blocked: 'Blocked',
  overviewUnavailable: 'Overview is not available yet.',
  invalidSpecDrop:
    'Only Draft → In review (submit) and In review → Draft are allowed on the board. Approve from the spec page.',
  invalidTaskDrop: 'This move is not allowed. Tasks follow Todo → In progress → In review → Done.',
  inProgressToDone: 'A task must go through In review before Done.',
  approvedByAuthor: 'Approved by author',
  selfApprovalNotice: 'You are approving your own spec; it will be recorded as approved by the author.',
  amendmentNotice: 'Amendment: a change note is required; no re-approval needed.',
  noChanges: 'No changes',
  unsavedChanges: 'You have unsaved changes. Discard them?',
  readOnlyTask: 'Done and cancelled tasks are read-only except branch and pull request. Reopen to edit.',
  coverageInfo: 'Coverage is informative only: it never blocks submit, approve or start.',
  epicStatusCalculated:
    'The epic status is calculated from its specs: Planned until a spec starts, In progress while any spec is open, Done when every spec is done. Cancel is the only manual status.',
  archivedAppNotice: 'Archived apps disappear from selectors; links with existing specs are kept. Nothing is deleted.',
  newTask: 'New task',
  emptySpecContent: 'This spec has no content yet. Write it before sending for review.',
  moreActions: 'More actions',
} as const

export const SPEC_ACTION_LABELS: Record<SpecAction | 'edit' | 'copy-link', string> = {
  submit: 'Submit for review',
  'back-to-draft': 'Back to draft',
  approve: 'Approve',
  'remove-approval': 'Remove approval',
  cancel: 'Cancel spec',
  reopen: 'Reopen',
  edit: 'Edit',
  'copy-link': 'Copy link',
}

export const TASK_ACTION_LABELS: Record<TaskAction, string> = {
  start: 'Start',
  stop: 'Stop',
  submit: 'Submit for review',
  'request-changes': 'Request changes',
  complete: 'Complete',
  cancel: 'Cancel task',
  reopen: 'Reopen',
}
