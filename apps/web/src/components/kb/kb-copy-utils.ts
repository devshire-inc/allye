import { kbErrorMessage } from '@/hooks/use-kb'
import { kbStrings } from '@/lib/kb-strings'

const t = kbStrings.personal

/**
 * Limits the copy route can raise (it shares the create path): `pages_per_space` for a top-level
 * copy, `children_per_parent` and `depth` for a nested parent, and the attachment limits of the
 * duplicated files. Anything else uses the generic fixed copy of its code.
 */
const COPY_LIMIT_COPY: Record<string, string> = {
  pages_per_space: t.spaceFull,
  children_per_parent: t.targetFull,
  depth: t.targetFull,
  attachments_per_page: t.copyAttachmentsLimit,
  tenant_attachment_storage: t.copyStorageFull,
  personal_attachment_storage: t.copyStorageFull,
}

export function kbCopyErrorMessage(error: unknown): string {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: unknown }
  const limit = (details as { limit?: unknown } | null | undefined)?.limit
  if (code === 'KB_LIMIT_EXCEEDED' && typeof limit === 'string' && Object.hasOwn(COPY_LIMIT_COPY, limit)) {
    return COPY_LIMIT_COPY[limit]
  }
  return kbErrorMessage(error)
}
