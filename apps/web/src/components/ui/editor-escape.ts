/** Escape events a container blocked for itself (e.g. a drawer that must not close) but left to the editor. */
export const inlineEditorEscapes = new WeakSet<Event>()

/**
 * For containers that `preventDefault()` an Esc so they don't close (Radix `onEscapeKeyDown`) while a field
 * inside them is being edited: the editor still treats that Esc as its own (cancel the field edit).
 */
export function keepEscapeForInlineEditor(event: Event): void {
  inlineEditorEscapes.add(event)
}
