
/** Cmd/Ctrl+/ (AC-33). Ignored when another handler took the key or an IME composition is running. */
export function isKbShortcutSheetKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === '/'
}

