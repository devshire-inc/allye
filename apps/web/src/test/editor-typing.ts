import type { Editor } from '@tiptap/react'

/**
 * Types into a Tiptap editor the way a browser does under fast input, to reproduce React #185:
 * every character is a transaction dispatched from inside an `input` event (React gives the resulting
 * setState the synchronous, discrete priority) and only microtasks run between characters, so React's
 * synchronous work is flushed while default-priority work (Scheduler tasks) is starved — as when the
 * browser keeps prioritizing input tasks. Returns the errors thrown by the dispatches.
 *
 * Call with `IS_REACT_ACT_ENVIRONMENT = false` (real scheduling, not `act` batching).
 */
export async function typeWithStarvedScheduler(editor: Editor, text: string): Promise<string[]> {
  const thrown: string[] = []
  const dom = editor.view.dom
  let next = ''
  const onInput = () => {
    try {
      editor.view.dispatch(editor.state.tr.insertText(next))
    } catch (e) {
      thrown.push(e instanceof Error ? e.message : String(e))
    }
  }
  dom.addEventListener('input', onInput)
  try {
    for (const ch of text) {
      next = ch
      dom.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }))
      // Microtasks only (React's sync lane flush), never a macrotask.
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }
  } finally {
    dom.removeEventListener('input', onInput)
  }
  return thrown
}

/** Lets React's real (non-act) scheduling run for a test, restoring the act environment afterwards. */
export async function withRealScheduling<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = g.IS_REACT_ACT_ENVIRONMENT
  g.IS_REACT_ACT_ENVIRONMENT = false
  try {
    return await fn()
  } finally {
    g.IS_REACT_ACT_ENVIRONMENT = previous
  }
}

export const isUpdateDepthError = (value: unknown) =>
  /Maximum update depth|#185/.test(value instanceof Error ? value.message : String(value))
