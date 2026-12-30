import type { LiveTrail } from '@/types/live.types'
import type { TimelineCrewEntry } from './timeline'

// Exact command state (ALY-270 AC-08, D-01, D-11): what the activity items say about an agent's current command.
// Pure, reads no clock: `commandElapsed` takes the server-adjusted time. An agent with no `tu` has none.

/** A running command stops counting here and reads as no end reported. */
export const COMMAND_CAP_MS = 86_400_000

export interface CommandState {
  state: 'running' | 'ended'
  atMs: number
  /** Null while it runs, and on a command that stopped running with no end known. */
  endMs: number | null
}

export interface CommandElapsed {
  /** Null when no end is known and the command no longer runs. */
  ms: number | null
  noEndReported: boolean
}

interface Phrase {
  tu: string | null
  atMs: number
  endMs: number | null
}

function phrasesOf(trail: Pick<LiveTrail, 'items'> | null | undefined): Phrase[] {
  return (trail?.items ?? []).flatMap(({ at, tu, end }) => {
    const atMs = Date.parse(at)
    if (Number.isNaN(atMs)) return []
    const endMs = end === undefined ? NaN : Date.parse(end)
    return [{ tu: tu ?? null, atMs, endMs: Number.isNaN(endMs) ? null : endMs }]
  })
}

/**
 * The agent's newest command. A reported end wins, from whichever source has it; else a strictly newer phrase closes it
 * at that phrase's time (D-01), so a copy of the same phrase with the command fields cleaned closes nothing.
 */
function commandOf(phrases: readonly Phrase[], running: boolean): CommandState | null {
  const ordered = [...phrases].sort((a, b) => a.atMs - b.atMs)
  const commands = ordered.filter((p) => p.tu !== null)
  const newest = commands[commands.length - 1]
  if (newest === undefined) return null
  const copies = commands.filter((p) => p.tu === newest.tu)
  const atMs = copies[0].atMs
  const endMs = copies.find((p) => p.endMs !== null)?.endMs ?? ordered.find((p) => p.atMs > newest.atMs)?.atMs ?? null
  if (endMs !== null) return { state: 'ended', atMs, endMs: Math.max(atMs, endMs) }
  return { state: running ? 'running' : 'ended', atMs, endMs: null }
}

/** The newest command of one crew entry, from its own trail: `active` is its run and agent still running (`crewEntry`). */
export function entryCommand({ trail, active }: { trail?: Pick<LiveTrail, 'items'> | null; active: TimelineCrewEntry['active'] }): CommandState | null {
  return commandOf(phrasesOf(trail), active)
}

/**
 * What a command shows at `nowMs`, the server-adjusted time: its elapsed time, computed and never counted. A running
 * command caps at COMMAND_CAP_MS with no end reported; a reported end is final, whatever its length.
 */
export function commandElapsed({ state, atMs, endMs }: CommandState, nowMs: number): CommandElapsed {
  if (endMs !== null) return { ms: endMs - atMs, noEndReported: false }
  if (state === 'ended') return { ms: null, noEndReported: true }
  const ms = Math.max(0, nowMs - atMs)
  return ms >= COMMAND_CAP_MS ? { ms: COMMAND_CAP_MS, noEndReported: true } : { ms, noEndReported: false }
}
