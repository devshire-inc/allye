// How far a chosen permission option reaches, as fixed app words (ALY-291 AC-06, AC-09). A scope this app does not know
// reads as the widest (mode). `once` has no mark. The wire label is never a source of these words.

export interface ScopeMark {
  text: string
  tone: 'neutral' | 'red'
}

export function scopeMark(scope: string): ScopeMark | null {
  switch (scope) {
    case 'once':
      return null
    case 'session':
      return { text: 'this session', tone: 'neutral' }
    case 'folder':
      return { text: 'whole folder', tone: 'red' }
    case 'persistent':
      return { text: 'persists', tone: 'red' }
    default:
      return { text: 'changes mode', tone: 'red' }
  }
}

/** The words alone, for text-only rows. */
export function scopeMarkText(scope: string): string | null {
  return scopeMark(scope)?.text ?? null
}
