import { useRef } from 'react'
import { useEditorState, type Editor } from '@tiptap/react'

/**
 * Subscribes a toolbar to the editor through Tiptap's `useEditorState`: the component re-renders only when
 * `probe(editor)` changes (deep equal), never once per ProseMirror transaction. A forced re-render on every
 * transaction (DOMObserver → dispatchTransaction → setState) fed React's "Maximum update depth exceeded"
 * (#185) while typing in editors rendered inside dialogs / context menus.
 */
export function useEditorUiState<T>(editor: Editor | null, probe: (editor: Editor) => T): T | null {
  const probeRef = useRef(probe)
  probeRef.current = probe
  return useEditorState({
    editor,
    selector: ({ editor: e }) => (e && !e.isDestroyed ? probeRef.current(e) : null),
  })
}
