/**
 * The one KB shortcut the dialogs bind besides Cmd/Ctrl+/ (`isKbShortcutSheetKey`): Alt+N, "new note", as
 * v1 (`kb-capture-utils`, which cannot be imported: it pulls the page session and sonner). Never Cmd/Ctrl+K,
 * the palette owns it.
 */

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return true
  const host = target.closest('[contenteditable]')
  return !!host && host.getAttribute('contenteditable') !== 'false'
}

/** True when the keydown is Alt+N, matched so that typing with Option+N (ñ, ã) is never hijacked. */
export function isKbNewNoteHotkey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.keyCode === 229) return false
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (typeof event.key !== 'string') return false
  const key = event.key.toLowerCase()
  // On macOS Option+N is a dead key (types ñ, ã): inside text fields only the typed letter counts.
  return isEditableTarget(event.target) ? key === 'n' : key === 'n' || event.code === 'KeyN'
}

/** Another dialog (or sheet) is on screen: shortcuts do not stack over it. */
export function anotherDialogIsOpen(): boolean {
  return !!document.querySelector('[role="dialog"], [role="alertdialog"]')
}

/** A text field keeps its own keys. */
export function isTextFieldTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
}

/**
 * True when a pane key must be ignored (ALY-159 AC-13): the target is an input, textarea, select or
 * contenteditable, or an IME composition is running. Works on native and React keyboard events.
 */
export function isPaneKeyBlocked(event: {
  target: EventTarget | null
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean }
}): boolean {
  if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return true
  return isEditableTarget(event.target)
}
