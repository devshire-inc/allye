import { useEffect, useRef } from 'react'
import { isKbShortcutSheetKey } from '@/components/kb/kb-shortcut-utils'
import { useKbDialogs } from '../dialog-store'
import { KbCopyDialog } from './KbCopyDialog'
import { KbCreateDialog } from './KbCreateDialog'
import { anotherDialogIsOpen, isKbNewNoteHotkey, isTextFieldTarget } from './hotkeys'
import { KbMoveDialog } from './KbMoveDialog'
import { KbShortcutsDialog } from './KbShortcutsDialog'
import { useKbCapture } from './use-kb-capture'

/**
 * Renders the dialog of the open `useKbDialogs()` request (AC-04) and clears it when it is dismissed or done
 * (`close()`); one dialog at a time. Mount it through `KbLayout`'s `dialogs` slot, which is inside the
 * store's provider and under the shell's `ConfirmProvider` (the Composer asks before discarding work).
 *
 * It also owns the two shortcuts v1 bound inside the KB: Cmd/Ctrl+/ (the shortcut sheet) and Alt+N (new
 * note, which captures into the Inbox). Cmd/Ctrl+K stays with the palette.
 */
export function KbDialogHost() {
  const { request, show, close } = useKbDialogs()
  const sheetOpen = request?.kind === 'shortcuts'
  const capture = useKbCapture()

  // Focus goes back to what had it before the dialog (the dialogs have no trigger, so Radix cannot know it).
  const returnTo = useRef<HTMLElement | null>(null)
  const open = request !== null && request.kind !== 'capture'
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (target instanceof HTMLElement && !target.closest('[role="dialog"], [role="alertdialog"]')) returnTo.current = target
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])
  useEffect(() => {
    if (open) return
    const element = returnTo.current
    const timer = window.setTimeout(() => {
      if (element?.isConnected && !anotherDialogIsOpen() && document.activeElement !== element) element.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [open])

  // `capture` has no dialog: the request is released at once and the host (always mounted) runs it.
  useEffect(() => {
    if (request?.kind !== 'capture') return
    close()
    capture()
  }, [request, close, capture])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKbShortcutSheetKey(event)) {
        // A text field keeps its own keys, and the sheet does not stack over another dialog.
        if (isTextFieldTarget(event.target)) return
        if (!sheetOpen && anotherDialogIsOpen()) return
        event.preventDefault()
        if (sheetOpen) close()
        else show({ kind: 'shortcuts' })
        return
      }
      if (isKbNewNoteHotkey(event)) {
        if (anotherDialogIsOpen()) return
        event.preventDefault()
        show({ kind: 'capture' })
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [sheetOpen, show, close])

  if (!request) return null
  switch (request.kind) {
    case 'create':
    case 'template':
      return <KbCreateDialog key={`${request.kind}:${request.spaceKey}:${request.parentId ?? ''}`} request={request} />
    case 'capture':
      return null
    case 'move':
      return <KbMoveDialog key={`${request.spaceKey}:${request.pageIds.join(',')}`} request={request} />
    case 'copy':
      return <KbCopyDialog key={(request.pageIds ?? [request.pageId]).join(',')} request={request} />
    case 'shortcuts':
      return <KbShortcutsDialog />
  }
}
