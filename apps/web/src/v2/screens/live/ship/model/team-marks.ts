import type { LiveRun } from '@/types/live.types'

// Colour and letter of every session on the ship (ALY-325 BR-02, BR-05). They belong to the session id, never to a text, and stay on
// this device while the session is in the snapshot. Sign-out clears every `allye_` key.

export const TEAM_MARKS_KEY = 'allye_v2_live_teams'
/** The colours of `art/palette.ts`; a test holds the two equal. */
export const MARK_COLOURS = 6

export interface TeamMark {
  colour: number
  letter: string
}
export type TeamMarks = ReadonlyMap<string, TeamMark>

const LETTER = /^[A-Z][0-9]{0,2}$/

/** A to Z, then A2 to Z2, and so on. */
export const letterAt = (i: number): string => `${String.fromCharCode(65 + (i % 26))}${i < 26 ? '' : Math.floor(i / 26) + 1}`

/**
 * Known sessions keep their mark, gone ones lose it, and a new one takes the first free letter and the colour fewest sessions have.
 * Oldest session first, so the same snapshot gives the same marks. Returns `known` itself when nothing changes.
 */
export function assignMarks(known: TeamMarks, runs: readonly Pick<LiveRun, 'id' | 'startedAt'>[]): TeamMarks {
  const marks = new Map<string, TeamMark>()
  for (const { id } of runs) {
    const mark = known.get(id)
    if (mark !== undefined) marks.set(id, mark)
  }
  const fresh = runs.filter(({ id }) => !marks.has(id)).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
  if (fresh.length === 0 && marks.size === known.size) return known
  for (const { id } of fresh) {
    const letters = new Set([...marks.values()].map((mark) => mark.letter))
    const uses = Array.from({ length: MARK_COLOURS }, (_, colour) => [...marks.values()].filter((mark) => mark.colour === colour).length)
    let i = 0
    while (letters.has(letterAt(i))) i += 1
    marks.set(id, { colour: uses.indexOf(Math.min(...uses)), letter: letterAt(i) })
  }
  return marks
}

const isMark = (value: unknown): value is TeamMark => {
  if (typeof value !== 'object' || value === null) return false
  const { colour, letter } = value as Record<string, unknown>
  return Number.isInteger(colour) && (colour as number) >= 0 && (colour as number) < MARK_COLOURS && typeof letter === 'string' && LETTER.test(letter)
}

export function readTeamMarks(): TeamMarks {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(TEAM_MARKS_KEY) ?? '{}')
    if (typeof stored !== 'object' || stored === null) return new Map()
    return new Map(Object.entries(stored).flatMap(([id, mark]) => (isMark(mark) ? [[id, { colour: mark.colour, letter: mark.letter }] as const] : [])))
  } catch {
    return new Map()
  }
}

export function writeTeamMarks(marks: TeamMarks): void {
  try {
    window.localStorage.setItem(TEAM_MARKS_KEY, JSON.stringify(Object.fromEntries(marks)))
  } catch {
    // Blocked or full storage: the marks last as long as the screen.
  }
}
