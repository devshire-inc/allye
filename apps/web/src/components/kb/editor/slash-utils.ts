import { useEffect, useReducer } from 'react'
import type { Editor, Range } from '@tiptap/core'
import { PluginKey } from '@tiptap/pm/state'
import { kbStrings } from '@/lib/kb-strings'
import type { KbSlashItemId } from '@/lib/kb-strings/menus'

const t = kbStrings.menus.slash

/** The closed set of slash items (AC-03), in menu order. */
export const KB_SLASH_ITEM_IDS = [
  'heading1',
  'heading2',
  'heading3',
  'bulletList',
  'orderedList',
  'taskList',
  'quote',
  'codeBlock',
  'table',
  'callout',
  'mermaid',
  'image',
  'file',
  'divider',
] as const satisfies readonly KbSlashItemId[]

export interface KbSlashItem {
  id: KbSlashItemId
  label: string
  description: string
  keywords: readonly string[]
}

export interface KbSlashState {
  open: boolean
  range: Range | null
  query: string
  index: number
  /** Start of a trigger the user closed with Escape: it stays closed until that `/` is gone. */
  dismissedFrom: number | null
}

export const CLOSED: KbSlashState = { open: false, range: null, query: '', index: 0, dismissedFrom: null }

export const kbSlashKey = new PluginKey<KbSlashState>('kbSlashMenu')

/**
 * Re-renders `editor`'s floating menus on every transaction / focus change and when the viewport
 * moves (scroll of any ancestor, resize). Updates are coalesced to one per animation frame, so the
 * overlays (fixed-position) follow their anchor without work on every event.
 */
export function useKbEditorTick(editor: Editor | null): void {
  const [, force] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!editor) return undefined
    let frame = 0
    const update = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        force()
      })
    }
    editor.on('transaction', update)
    editor.on('focus', update)
    editor.on('blur', update)
    // Capture: scroll events do not bubble, this also sees any scrolling ancestor.
    window.addEventListener('scroll', update, { capture: true, passive: true })
    window.addEventListener('resize', update, { passive: true })
    return () => {
      editor.off('transaction', update)
      editor.off('focus', update)
      editor.off('blur', update)
      window.removeEventListener('scroll', update, { capture: true })
      window.removeEventListener('resize', update)
      if (frame !== 0) cancelAnimationFrame(frame)
    }
  }, [editor])
}

/** Screen coordinates of a document position; `null` when the view cannot measure it. */
export function kbCoordsAt(editor: Editor, pos: number): { left: number; right: number; top: number; bottom: number } | null {
  try {
    return editor.view.coordsAtPos(Math.max(0, Math.min(pos, editor.state.doc.content.size)))
  } catch {
    return null
  }
}

function itemAvailable(editor: Editor, id: KbSlashItemId): boolean {
  const nodes = editor.schema.nodes
  switch (id) {
    case 'callout':
      return !!nodes.kbCallout
    case 'mermaid':
      return !!nodes.kbMermaid
    case 'image':
    case 'file':
      // Only when the attachment extension is mounted (it needs the page it belongs to).
      return typeof (editor.commands as Record<string, unknown>).insertAttachment === 'function'
    case 'table':
      return !!nodes.table
    case 'taskList':
      return !!nodes.taskList
    default:
      return true
  }
}

/** Items available in this editor that match the typed text. */
export function getKbSlashItems(editor: Editor, query: string): KbSlashItem[] {
  const q = query.trim().toLowerCase()
  return KB_SLASH_ITEM_IDS.filter((id) => itemAvailable(editor, id))
    .map((id): KbSlashItem => ({ id, ...t.items[id] }))
    .filter((item) => q === '' || item.label.toLowerCase().includes(q) || item.keywords.some((k) => k.includes(q)))
}
