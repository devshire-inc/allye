import { toUserError, type UserError } from '@v2/ui'
import { kbCopyErrorMessage } from '@/components/kb/kb-copy-utils'
import { kbStrings } from '@/lib/kb-strings'

/** `details.limit` of a full Inbox: the personal Inbox is the children of its root. */
const KB_INBOX_FULL_LIMIT = 'children_per_parent'

const GENERIC: UserError = { title: kbStrings.shell.errors.generic, isUnexpected: false }

/** The one `UserError` a dialog shows for a failure: KB code copy plus the server detail (AC-14). */
export function kbDialogError(error: unknown, operation: string): UserError {
  return toUserError(error, { operation }) ?? GENERIC
}

/** Copy failures: the limit that was hit has its own copy (v1 `kbCopyErrorMessage`), else the coded one. */
export function kbCopyDialogError(error: unknown): UserError {
  const base = kbDialogError(error, 'kb.copy')
  const { code, details } = (error ?? {}) as { code?: unknown; details?: unknown }
  const limit = (details as { limit?: unknown } | null | undefined)?.limit
  if (code !== 'KB_LIMIT_EXCEEDED' || typeof limit !== 'string') return base
  const title = kbCopyErrorMessage(error)
  return title === kbStrings.shell.errors.KB_LIMIT_EXCEEDED ? base : { ...base, title }
}

/** Whether a capture failed because the Inbox is full (the fixed copy replaces the API text). */
export function isInboxFull(error: unknown): boolean {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: unknown }
  const limit = (details as { limit?: unknown } | null | undefined)?.limit
  return code === 'KB_LIMIT_EXCEEDED' && limit === KB_INBOX_FULL_LIMIT
}
