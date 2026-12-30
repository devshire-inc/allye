import { useRef, useState } from 'react'
import { Button, Sheet, SheetCloseButton, SheetContent, SheetTitle } from '@v2/ui'

import { useIsMobile } from '@/hooks/use-mobile'
import type { LiveSpec } from '@/types/live.types'
import { AnswerSlot } from '../answer/AnswerSlot'
import { useAnswer } from '../answer/answer-context'
import type { OpenKey } from '../model/peek'
import { requestViewState, type RequestViewState } from '../model/requests'
import { taskStatusWord } from '../model/summary'
import { UNTITLED_TASK, type TreeCallRow, type TreeParRow, type TreeRoundRow, type TreeRow, type TreeStateRow, type TreeTaskRow } from '../model/tree'
import { CallRow } from './CallRow'
import { KeyLink } from './KeyLink'
import { TreeChip, type TreeChipTone } from './StepChips'
import { TaskGlyph } from './TaskGlyph'
import { TimeCell } from './TreeParts'
import { DENSITY, TASK_VIEW, densityOf, isDeep, rail } from './tree-view'

// The rows under a node and at the root of the flight-log tree (ALY-264 AC-07, AC-15, AC-16, AC-17; LtTreeDesk and
// LtTreePhone v149 `pushItems`, at the density of `ctx.compact`): call rows (CallRow), task moves, session state rows, the "∥ N in parallel" marker and the round
// marker. Each is an `li` with `data-kind` and `data-depth`; every word is fixed vocabulary from the model. The newest
// needs-you row also carries the session's answer slot (ALY-270 AC-10, AC-16): inline on desktop, in the v2 sheet below
// 1024. The answer context is read only by the leaf below the row, so a request change renders no tree row.

export interface TreeRowContext {
  specs: readonly LiveSpec[]
  onOpenKey: OpenKey
  compact: boolean
  motion: boolean
  /** The id of a running call started after the tree mounted (its row rises once, AC-29), else null. */
  riseId: string | null
  /** Task nodes of the tree (the Strategist "✓ N slices" chip). */
  taskNodeCount: number
  /** The clarity layer (ALY-284 C-04): the live set and the task nodes' titles by key; absent while it is off. */
  clarity?: { live: readonly string[]; titles: ReadonlyMap<string, string> }
}

function TaskRow({ row, ctx }: { row: TreeTaskRow; ctx: TreeRowContext }) {
  const { entry } = row
  const view = TASK_VIEW[entry.to]
  const density = densityOf(ctx.compact)
  const d = DENSITY[density]
  return (
    <li data-kind="task" data-depth={row.depth} data-entry-id={entry.id}>
      <div className="flex items-center gap-ay-10">
        <TimeCell at={entry.at} compact={ctx.compact} />
        <div data-rail="" className={rail({ density, deep: isDeep(row.depth) })}>
          <span className={`flex min-w-ay-0 items-center gap-ay-8 py-ay-2 ${d.rowPad}`}>
            <TaskGlyph view={view.glyph} size="sm" className={view.color} />
            {/* The key sits outside the truncating span, so its hit area (phone, ALY-286.10) is not clipped by the ellipsis. */}
            <span className={`flex min-w-ay-0 items-baseline font-mono text-ay-m ${d.taskText}`}>
              <KeyLink value={entry.taskKey} specs={ctx.specs} onOpen={ctx.onOpenKey} className={`shrink-0 ${d.taskText}`} />
              <span className="min-w-ay-0 truncate whitespace-pre">{`  ${taskStatusWord(entry.from)} → ${taskStatusWord(entry.to)}`}</span>
            </span>
          </span>
        </div>
      </div>
    </li>
  )
}

/** The views with something to decide, which go in the sheet; any other view is status the row can carry itself. */
const SHEET_VIEWS: ReadonlySet<RequestViewState> = new Set(['answerable', 'submitting', 'error'])

/** The request has something to decide (the sheet's rule): the Captain card's "Answer" control and the row's button share it. */
export function useAnswerOffered(): boolean {
  const { request, hasSecret, local } = useAnswer()
  // No clock here, so a time-out shows in the slot's own countdown: a card must not tick.
  return request !== null && SHEET_VIEWS.has(requestViewState(request, { hasSecret, nowMs: 0, local }))
}

/**
 * Below 1024: an "answer" button opens the sheet, on the owner's action only, and the panel exists only while it is
 * open, so a closing sheet takes no click. The sheet is `bg-ay-bg`, the panel's surface, in place of the bottom sheet's `r`. Nothing to decide: no button,
 * the status inline, and the box takes the focus back when the sheet closes without its button.
 */
function SheetAnswer() {
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const offered = useAnswerOffered()
  return (
    <div ref={box} tabIndex={-1} className="flex min-w-ay-0 flex-col items-start gap-ay-8 outline-none">
      {offered ? (
        <Button ref={opener} variant="secondary" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          answer
        </Button>
      ) : null}
      {offered || open ? null : <AnswerSlot />}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          padded
          aria-describedby={undefined}
          className="bg-ay-bg"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const target = opener.current ?? box.current
            target?.focus({ preventScroll: true })
          }}
        >
          <div className="flex items-center gap-ay-8">
            <SheetTitle className="min-w-ay-0 flex-1 truncate text-ay-md">Answer the session</SheetTitle>
            <SheetCloseButton label="Close answer" />
          </div>
          {open ? <AnswerSlot userOpened /> : null}
        </SheetContent>
      </Sheet>
    </div>
  )
}

/** The inline slot takes no focus: the tree never moves it on its own (AC-15). */
function TreeAnswer() {
  return useIsMobile() ? <SheetAnswer /> : <AnswerSlot />
}

const STATE_TONES: Record<TreeStateRow['state'], TreeChipTone> = { waiting_input: 'warn', error: 'error', ended: 'ok' }

/** A needs-you, error or ended row: solid only while the session waits for you; a past state is dashed and dimmed. */
function StateRow({ row, ctx }: { row: TreeStateRow; ctx: TreeRowContext }) {
  const live = row.state === 'waiting_input' && !row.answered
  let sub = 'session state'
  if (row.state === 'waiting_input') sub = live ? 'session state · shown because it needs you' : 'answered · resumed'
  const density = densityOf(ctx.compact)
  const deep = isDeep(row.depth)
  return (
    <li data-kind="state" data-depth={row.depth} data-state={row.state}>
      <div className="flex items-center gap-ay-10">
        <TimeCell at={row.at} compact={ctx.compact} />
        <div data-rail="" className={rail({ density, deep })}>
          <span className={`flex flex-wrap items-center gap-ay-8 py-ay-2 ${DENSITY[density].rowPad}`}>
            <TreeChip label={row.text} tone={STATE_TONES[row.state]} dashed={!live} dim={!live} density={density} />
            <span className="font-mono text-ay-2xs text-ay-m">{sub}</span>
          </span>
        </div>
      </div>
      {row.answerSlot === true ? (
        <div data-answer-row="" className="flex gap-ay-10">
          <TimeCell at={null} compact={ctx.compact} />
          <div data-rail="" className={rail({ density, deep })}>
            <div className={`py-ay-2 ${DENSITY[density].rowPad}`}>
              <TreeAnswer />
            </div>
          </div>
        </div>
      ) : null}
    </li>
  )
}

function ParRow({ row, ctx }: { row: TreeParRow; ctx: TreeRowContext }) {
  const density = densityOf(ctx.compact)
  return (
    <li data-kind="par" data-depth={row.depth}>
      <div className="flex items-center gap-ay-10">
        <TimeCell at={null} compact={ctx.compact} />
        <div data-rail="" className={rail({ par: true, density, deep: isDeep(row.depth) })}>
          <span className={`py-ay-2 font-ay-hud text-ay-2xs text-ay-blue ${DENSITY[density].rowPad}`}>{row.text}</span>
        </div>
      </div>
    </li>
  )
}

function RoundRow({ row, ctx }: { row: TreeRoundRow; ctx: TreeRowContext }) {
  const density = densityOf(ctx.compact)
  const d = DENSITY[density]
  return (
    <li data-kind="round" data-depth={row.depth}>
      <div className="flex items-center gap-ay-10">
        <TimeCell at={null} compact={ctx.compact} />
        <div data-rail="" className={rail({ density, deep: isDeep(row.depth) })}>
          <span className={`py-ay-4 font-ay-hud text-ay-blue ${d.rowPad} ${d.round}`}>{row.text}</span>
        </div>
      </div>
    </li>
  )
}

/** The title beside a keyed call (ALY-284 AC-09): a task with no node or no title has none. */
function callTitle({ entry }: TreeCallRow, ctx: TreeRowContext): string | undefined {
  const title = entry.taskKey !== null ? ctx.clarity?.titles.get(entry.taskKey) : undefined
  return title === UNTITLED_TASK ? undefined : title
}

/** One row of a node or of the root, by kind. */
export function TreeRowItem({ row, ctx }: { row: TreeRow; ctx: TreeRowContext }) {
  switch (row.kind) {
    case 'call':
      return (
        <CallRow
          row={row}
          specs={ctx.specs}
          onOpenKey={ctx.onOpenKey}
          compact={ctx.compact}
          motion={ctx.motion}
          rise={row.entry.id === ctx.riseId}
          taskNodeCount={ctx.taskNodeCount}
          taskTitle={callTitle(row, ctx)}
          // The session row is no step: a plain session keeps its whole trail (D-09).
          hideHousekeeping={ctx.clarity !== undefined && row.id !== 'session'}
        />
      )
    case 'task':
      return <TaskRow row={row} ctx={ctx} />
    case 'state':
      return <StateRow row={row} ctx={ctx} />
    case 'par':
      return <ParRow row={row} ctx={ctx} />
    case 'round':
      return <RoundRow row={row} ctx={ctx} />
  }
}
