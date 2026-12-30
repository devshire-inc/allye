import { useCallback, type KeyboardEvent } from 'react'
import { isPaneKeyBlocked } from './dialogs/hotkeys'

export interface KbPaneKeysOptions {
  /** Cmd/Ctrl+ArrowUp: focus the space row of `from` (the focused element), without navigating. */
  onRoot: (from: HTMLElement | null) => void
  /** `/`: focus the pane search box. */
  onSearch: () => void
  /** `m` on a focused row, or Shift+Cmd/Ctrl+M inside the pane: open Move to… for that page (ALY-161.3). */
  onMove?: (pageId: string) => void
  /**
   * Move needs write capability (`kb.tree.reorder`) on the row's space: `false` binds nothing, a function answers
   * per focused row id (the tree pane holds several spaces, ALY-253.3).
   */
  canMove?: boolean | ((pageId: string) => boolean)
}

/**
 * Keys of the KB pane region (ALY-159 BR-11, AC-12, AC-13; ALY-253 AC-19). Props for the pane element only: there
 * is no document or window listener. Up, Down, Home, End, Right, Left, Enter and Space are the Tree's (tree mode,
 * roving tabindex); this adds what the Tree does not handle, Cmd/Ctrl+Up and `/`. A key the Tree already handled
 * arrives with `defaultPrevented` and is not run twice. Every key is ignored in a text field, a contenteditable or
 * during IME composition. Move to… (ALY-161.3, D-09): `m` (no modifier) on a focused row, and Shift+Cmd/Ctrl+M
 * anywhere inside the pane (it acts on the focused row); both only with write capability, and `preventDefault` only
 * when the picker is actually requested. Shift+Cmd+M is reserved by Chrome/Edge on macOS and Firefox, which is why
 * the menus are the primary path.
 */
export function useKbPaneKeys({ onRoot, onSearch, onMove, canMove = false }: KbPaneKeysOptions) {
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || isPaneKeyBlocked(event)) return
      const chord = event.ctrlKey || event.metaKey
      const target = event.target instanceof HTMLElement ? event.target : null
      if (chord && !event.shiftKey && !event.altKey && event.key === 'ArrowUp') {
        event.preventDefault()
        if (!event.repeat) onRoot(target)
        return
      }
      if (event.key === '/' && !chord && !event.altKey) {
        event.preventDefault()
        onSearch()
        return
      }
      if (canMove !== false && event.key.toLowerCase() === 'm' && !event.altKey && !event.repeat) {
        const plain = !chord && !event.shiftKey
        const chorded = chord && event.shiftKey
        if (!plain && !chorded) return
        const id = target?.closest<HTMLElement>('[role="treeitem"]')?.dataset.nodeId
        if (!id) return
        if (typeof canMove === 'function' && !canMove(id)) return
        event.preventDefault()
        onMove?.(id)
      }
    },
    [onRoot, onSearch, onMove, canMove],
  )
  return { onKeyDown }
}
