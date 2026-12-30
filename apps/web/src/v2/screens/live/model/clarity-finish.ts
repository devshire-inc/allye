import type { Clarity, ClarityLine } from './clarity'
import type { TimelineCrewEntry } from './timeline'

// The Finish node (ALY-284 AC-17, AC-18; LcTreeDesk v163 `finish`, `capf`). Outside `TreeModel.nodes` on purpose (C-05):
// it never counts as a phase or a task; follow mode keeps it in view only while it is `live`, from the rendered row
// (ALY-284.20), and reads nothing here. Pure and with no clock: a duration to now is
// `durationMs` null, for a leaf to tick. Its lines are the model's, so without texts it has none (AC-42).

export interface FinishChip {
  label: string
  tone: 'accent' | 'ok' | 'muted'
  dashed: boolean
}

export interface FinishModel {
  chip: FinishChip
  text: string
  /** The chip reads finishing: the row is lit and the list is the live tail. */
  live: boolean
  /** Every captain line after the last crew report ended, oldest first. */
  lines: readonly ClarityLine[]
  /** First to last line once done; null while it runs to now, or with no line. */
  durationMs: number | null
  /** The API keeps fewer items than the trail counts, so the list may start late and the duration is a floor. */
  truncated: { shown: number; count: number } | null
}

const FINISHING: FinishChip = { label: '▶ finishing', tone: 'accent', dashed: false }
const DONE: FinishChip = { label: '✓ done', tone: 'ok', dashed: false }
const QUEUED: FinishChip = { label: 'queued', tone: 'muted', dashed: true }

function lastReportEnd(crew: readonly TimelineCrewEntry[]): number {
  let last = 0
  for (const { endedAt } of crew) {
    const end = endedAt === null ? NaN : Date.parse(endedAt)
    if (end > last) last = end
  }
  return last
}

export function finishOf(c: Clarity, crew: readonly TimelineCrewEntry[]): FinishModel {
  const allDone = c.total > 0 && c.done === c.total
  const closed = c.ended || c.pr !== null
  const live = allDone && c.solo
  let lines: readonly ClarityLine[] = []
  if (allDone && c.crewOut === 0) {
    const after = lastReportEnd(crew)
    lines = c.lines.filter((l) => l.atMs > after)
  }
  const count = c.trailCount ?? 0
  return {
    chip: live ? FINISHING : closed ? DONE : QUEUED,
    text: c.pr !== null ? `Final tests ✓ · PR #${c.pr} opened` : 'Final tests · push · PR',
    live,
    lines,
    durationMs: closed && lines.length > 0 ? lines[lines.length - 1].atMs - lines[0].atMs : null,
    truncated: lines.length > 0 && count > c.lines.length ? { shown: lines.length, count } : null,
  }
}
