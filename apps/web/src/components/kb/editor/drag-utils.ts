import { useSyncExternalStore } from 'react'
import type { Editor } from '@tiptap/core'
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'

/** Moves the top-level block at `pos` one place up (`-1`) or down (`1`). Returns its new position. */
export function moveKbBlock(editor: Editor, pos: number, direction: -1 | 1): number | null {
  const { state, view } = editor
  const { doc } = state
  const node = doc.nodeAt(pos)
  if (!node || doc.resolve(pos).depth !== 0) return null
  const index = doc.resolve(pos).index()
  const siblingIndex = index + direction
  if (siblingIndex < 0 || siblingIndex >= doc.childCount) return null
  const sibling = doc.child(siblingIndex)
  // Front matter is the first block of the page and stays there; nothing moves above it either.
  if (node.type.name === 'kbFrontMatter' || (direction < 0 && sibling.type.name === 'kbFrontMatter')) return null
  const tr = state.tr
  tr.delete(pos, pos + node.nodeSize)
  const newPos = direction < 0 ? pos - sibling.nodeSize : pos + sibling.nodeSize
  tr.insert(newPos, node)
  const { selection } = state
  if (selection.from >= pos && selection.to <= pos + node.nodeSize) {
    const shift = newPos - pos
    try {
      if (selection instanceof NodeSelection) tr.setSelection(NodeSelection.create(tr.doc, selection.from + shift))
      else if (selection instanceof TextSelection) tr.setSelection(TextSelection.create(tr.doc, selection.anchor + shift, selection.head + shift))
    } catch {
      tr.setSelection(Selection.near(tr.doc.resolve(newPos + 1)))
    }
  }
  view.dispatch(tr.scrollIntoView())
  return newPos
}

/** Position of the top-level block holding the selection. */
export function selectedKbBlockPos(editor: Editor): number | null {
  const { selection, doc } = editor.state
  if (selection instanceof NodeSelection && doc.resolve(selection.from).depth === 0) return selection.from
  const { $from } = selection
  return $from.depth >= 1 ? $from.before(1) : null
}

const COARSE_QUERY = '(pointer: coarse)'

function subscribeCoarse(cb: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mql = window.matchMedia(COARSE_QUERY)
  mql.addEventListener?.('change', cb)
  return () => mql.removeEventListener?.('change', cb)
}

function coarseSnapshot(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !!window.matchMedia(COARSE_QUERY).matches
}

/** True when the primary pointer is coarse (touch screens). */
export function useKbCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarse, coarseSnapshot, () => false)
}
