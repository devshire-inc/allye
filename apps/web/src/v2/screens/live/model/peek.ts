import type { LiveSpec } from '@/types/live.types'
import { safeSpecKey, safeTaskKey } from './timeline'

// Peek targets of the Live screen (ALY-259 BR-08, D-43). A key opens the peek only when it has the key
// shape AND is in the snapshot; anything else stays plain text. The peek itself is ALY-259.7.

export type PeekTarget = { kind: 'spec'; specKey: string } | { kind: 'task'; specKey: string; taskKey: string }

/** Intent of a key link: open the peek of `target`; `opener` gets the focus back when the peek closes. */
export type OpenKey = (target: PeekTarget, opener: HTMLElement) => void

/** The spec key of a task key: `ALY-2.1` is `ALY-2`. Expects a key that passed `safeTaskKey`. */
function specKeyOf(taskKey: string): string {
  return taskKey.slice(0, taskKey.lastIndexOf('.'))
}

/**
 * The task key of a task line of `specKey` (ALY-259 BR-08): `key` when it has the task key shape and belongs
 * to that spec, else null (the line stays plain text). One guard for the session tasks column and the spec peek.
 */
export function taskKeyOfSpec(key: unknown, specKey: string): string | null {
  const taskKey = safeTaskKey(key)
  return taskKey !== null && specKeyOf(taskKey) === specKey ? taskKey : null
}

/**
 * The peek target of a key, or null when the key is not a spec or task key, or is not in `specs` (a task key
 * needs its spec in the snapshot and the task in that spec's tasks).
 */
export function resolvePeekTarget(key: string, specs: readonly LiveSpec[]): PeekTarget | null {
  const taskKey = safeTaskKey(key)
  if (taskKey !== null) {
    const specKey = specKeyOf(taskKey)
    const spec = specs.find((s) => s.key === specKey)
    if (!spec || !Array.isArray(spec.tasks) || !spec.tasks.some((t) => t.key === taskKey)) return null
    return { kind: 'task', specKey, taskKey }
  }
  const specKey = safeSpecKey(key)
  if (specKey === null || !specs.some((s) => s.key === specKey)) return null
  return { kind: 'spec', specKey }
}
