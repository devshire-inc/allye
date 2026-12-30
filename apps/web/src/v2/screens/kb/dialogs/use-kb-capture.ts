import { useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { notifyError, toast } from '@v2/ui'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { kbStrings } from '@/lib/kb-strings'
import { useCaptureKbNote } from '../kb-dialog-queries'
import { isInboxFull } from './errors'
import { anotherDialogIsOpen } from './hotkeys'

const t = kbStrings.personal
/** Minimum gap between two captures: a held key or a double click must not fill the Inbox. */
export const KB_CAPTURE_COOLDOWN_MS = 1000

/**
 * `capture` (AC-04, v1 `KbCaptureListener`): there is no form. It creates an empty note in the personal
 * Inbox, opens it and says so; a second call while one is running says it is busy, and one inside the
 * cooldown is dropped. A failure is ONE toast (the full-Inbox copy by limit name, else the mapped copy with
 * the server detail). A hook of the always-mounted host, not a dialog: the request is released at once, and
 * the result must outlive it.
 */
export function useKbCapture(): () => void {
  const navigate = useNavigate()
  const capture = useCaptureKbNote()
  const { mutateAsync } = capture
  const busy = useRef(false)
  const lastAt = useRef(Number.NEGATIVE_INFINITY)

  return useCallback(() => {
    if (busy.current) {
      toast.info(t.captureBusy)
      return
    }
    const now = Date.now()
    if (now - lastAt.current < KB_CAPTURE_COOLDOWN_MS) return
    lastAt.current = now
    busy.current = true
    const startedAt = window.location.href
    mutateAsync()
      .then((result) => {
        // The user moved on (or another dialog took over) while the note was created: no focus theft.
        if (window.location.href !== startedAt || anotherDialogIsOpen()) {
          toast.success(t.captureCreated)
          return
        }
        const path = safeKbPath(result.url_path)
        if (path) navigate(path)
        toast.success(t.captureCreated)
      })
      .catch((error: unknown) => {
        if (isInboxFull(error)) toast.error(t.inboxFull)
        else notifyError(error, { operation: 'kb.capture' })
      })
      .finally(() => {
        busy.current = false
      })
  }, [mutateAsync, navigate])
}
