import { memo, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { DotGrid, Tabs, TabsContent, TabsList, TabsTrigger, type DotGridSize } from '@v2/ui'
import { FOCUS_RING } from '@v2/ui/focus'

import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import type { LiveRun, LiveSpec } from '@/types/live.types'
import { useAnswer } from '../answer/answer-context'
import { TrailFoldEpoch, useFollow, type NodeReveal } from '../hooks/use-follow'
import type { TreeClarity } from '../model/clarity-tree'
import { SHORT_ID_PLACEHOLDER } from '../model/format'
import type { OpenKey } from '../model/peek'
import { safeText } from '../model/safe-text'
import { taskNodeCount } from '../model/summary'
import { crewOut, runTrailEntry, timelineView, type TimelineEntry } from '../model/timeline'
import { buildTree, slotNodeToOpen, slotRowOf, type TreeCallRow } from '../model/tree'
import { JumpPill } from './JumpPill'
import { OlderRow, TimelineEmpty, TimelineError, TimelineLoading } from './TimelineStates'
import { FlightTree } from './TreeRoot'

// Session timeline: the flight log (ALY-259 AC-04..AC-09, AC-14, AC-16, AC-25, D-47, D-50, D-51, D-55; ALY-264
// AC-07, AC-08, AC-12, AC-20, AC-26, D-10, D-16, D-21; LtTreeDesk v149). Presentational: the screen passes the merged
// entries and the events query result; the body is the tree of `buildTree` (FlightTree), not capped (D-16: the old
// 14-row "earlier steps" collapse is not used). The manual open states, the task filter and the rise baseline are
// component state of the session view (`key={run.id}`), so a session switch resets them. Nothing here is a live
// region (AC-16). Motion is an accent only (bob on a running call glyph, a newly started call's rise, the PROGRESS tick
// and its cursor blink; the AC-29 catalogue): classes from the Live sheets, left out entirely under reduced motion, where the header
// says "motion reduced". The section carries `data-density`: `desk`, or `phone` (ALY-264.8, AC-09, AC-30;
// LtTreePhone v149), where the same renderer draws no time column, the 12 indent, the 24 call glyph and the
// phone node rows (`tree-view.ts` DENSITY), each node row one tap target, and the header reads "log". ALY-264.9 (AC-10,
// AC-23, D-12): every call carries its activity trail; a session without crew calls shows its run trail as the
// "Session" row under the root; the old session ticker is gone. ALY-264.16 (AC-22, AC-32, D-21): the open states,
// the follow mode, the "N new" counter and the task pick are `useFollow`'s; the header reads "● following live"
// while it follows, else the jump pill shows. The tree is always built from the unfiltered entries: a task pick
// scrolls to its node, opens and highlights it, and never hides another node or row. The section is focusable
// (tabIndex -1, `data-flight-log`): the focus fallback of the jump and of the key peek. ALY-270 AC-10: `Timeline` is a
// leaf on the answer context and passes the body the id of the request showing, so a change of that request renders
// no row. The slot stays on the row it landed on for as long as the id does (AC-19: a move would remount the panel and
// drop its draft). The node of the slot shows open without a manual state; follow mode still reads its own defaults,
// so a slot moves no scroll. ALY-284 (AC-12, AC-15, AC-16, C-06): a mission session has the pinned Captain card after
// the root and keeps its run trail there, so it has no session row and no empty state; follow mode scrolls below the
// card. On the phone the section clips instead of hiding: `overflow: hidden` would make it the scroll container sticky
// stops at, and it never scrolls (the page does). AC-22: while only the captain works the jump pill goes to that card.

const ALL = 'all'

/** Dot layers of the timeline card on desktop (LtDesk: b2 on 34 and b on 17; LtTreePhone draws none). */
const DOTS_WIDE: DotGridSize = 34
const DOTS_FINE: DotGridSize = 17

export interface TimelineProps {
  run: LiveRun
  /** `mergeTimeline` of the run's pages and tail, newest first. */
  entries: readonly TimelineEntry[]
  events: UseLiveRunEventsResult
  specs: readonly LiveSpec[]
  compact: boolean
  /** `prefers-reduced-motion: reduce`: no animation class, the "motion reduced" marker shows. */
  reducedMotion: boolean
  onOpenKey: OpenKey
  /** The section element, observed by the safety-net poll gate (plan decision c). */
  sectionRef?: Ref<HTMLElement>
  /** The 404 notice's "Back to sessions": clears the selected session. */
  onBackToSessions?: () => void
  /**
   * Bumped by every session pick in the strip, the selected session included (ALY-264 AC-22): a change follows again
   * and puts the tabs back on "all", without remounting the session view.
   */
  pickKey?: number
  /** "Open in the tree" of the Ship view (ALY-267 D-22): applied once the story is loaded, because the list holds its node only then. */
  revealNode?: NodeReveal | null
  /** The clarity layer (ALY-284 C-03): absent while it is off, null on a session that is no mission. */
  clarity?: TreeClarity | null
}

interface TimelineBodyProps extends TimelineProps {
  /** The request the session shows (`answerShowing`), else null: its answer slot goes on a needs-you row. */
  requestId: string | null
}

function TimelineView({ run, entries, events, specs, compact, reducedMotion, onOpenKey, sectionRef, onBackToSessions, pickKey = 0, revealNode = null, clarity, requestId }: TimelineBodyProps) {
  // The picked tab belongs to the session pick it was chosen under: a new pick reads as "all".
  const [chosen, setChosen] = useState<{ tab: string | null; pickKey: number }>({ tab: null, pickKey })
  const motion = !reducedMotion

  // Every row, never filtered (AC-32: the filter never hides a node; the whole list, no collapse: D-16).
  const view = useMemo(() => timelineView(entries), [entries])
  // Held here, read and written with each build: `buildTree` stays pure, and the build it needs is the one a change triggers.
  const slotPin = useRef<{ requestId: string; rowId: string } | null>(null)
  // A boolean: the clarity object changes per patch and must not rebuild the model.
  const clarityOn = clarity !== undefined
  const model = useMemo(() => {
    const pin = slotPin.current
    const next = buildTree({ run, entries: view.rows, specs, requestShowing: requestId !== null, slotRowId: pin?.requestId === requestId ? pin.rowId : null, clarity: clarityOn })
    const rowId = slotRowOf(next)
    if (requestId !== null && rowId !== null) slotPin.current = { requestId, rowId }
    return next
  }, [run, view.rows, specs, requestId, clarityOn])
  const rowClarity = useMemo(() => {
    if (clarity === undefined) return undefined
    const titles = new Map<string, string>()
    for (const n of model.nodes) if (n.taskKey !== null) titles.set(n.taskKey, n.title)
    return { live: clarity?.clarity.live ?? [], titles }
  }, [clarity, model.nodes])
  const pinnedRef = useRef<HTMLDivElement | null>(null)
  const captainSolo = clarity?.clarity.solo ?? false
  const follow = useFollow({ runId: run.id, model, pickKey, reveal: events.status === 'success' ? revealNode : null, pinnedRef, captainSolo })
  // `follow.toggle` flips the model's default, which this open is not: the first turn pins the node open, the second folds it.
  const slotNode = slotNodeToOpen(model, follow.open)
  const open = slotNode === null ? follow.open : new Map(follow.open).set(slotNode, true)
  const onToggle = (id: string) => {
    follow.toggle(id)
    if (id === slotNode) follow.toggle(id)
  }
  // The tasks to pick: every task node (a queued one included, AC-32) and every task key of a row.
  const taskKeys = useMemo(() => {
    const keys = new Set(view.taskKeys)
    for (const n of model.nodes) if (n.taskKey !== null) keys.add(n.taskKey)
    return [...keys].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  }, [view.taskKeys, model.nodes])
  // A picked task that left the tabs is no pick.
  const chosenTab = chosen.pickKey === pickKey ? chosen.tab : null
  const tab = chosenTab !== null && taskKeys.includes(chosenTab) ? chosenTab : ALL
  const onPick = (value: string) => {
    setChosen({ tab: value === ALL ? null : value, pickKey })
    if (value !== ALL) follow.pickTask(value)
  }
  const onJump = () => {
    setChosen({ tab: null, pickKey })
    follow.resume()
  }
  // A clarity patch never rebuilds the rows: the card takes it, the rest only asks whether there is a mission.
  const captain = clarity?.clarity ?? null
  const mission = captain !== null
  // AC-23: the run trail under the root, only without crew calls (the stored head-page trail plus the pushes), and never for a mission (ALY-284 AC-16).
  const sessionRow = useMemo((): TreeCallRow | null => {
    if (mission) return null
    const entry = runTrailEntry({ pages: events.pages, run, entries })
    return entry === null ? null : { kind: 'call', id: entry.id, depth: 1, entry, starting: null, par: false }
  }, [mission, events.pages, run, entries])

  // AC-29 (LtTreeDesk `cls: 'rise'` on the last started call, `run && a <= 1`): the newest call at the first loaded
  // render is the baseline; only a call started after it rises, while it runs and has at most one action, so a later
  // remount of its row (a fold and reopen, a move out of "Other") never replays it. Task moves and state rows never rise.
  const newestCall = entries.find((e) => e.kind === 'crew') ?? null
  const baseline = useRef<string | null | undefined>(undefined)
  if (baseline.current === undefined && events.status === 'success') baseline.current = newestCall?.id ?? null
  const riseId =
    motion &&
    baseline.current !== undefined &&
    newestCall !== null &&
    newestCall.active &&
    (newestCall.trail?.count ?? newestCall.trail?.items.length ?? 0) <= 1 &&
    newestCall.id !== baseline.current
      ? newestCall.id
      : null

  const id = safeText(run.shortId, 32, SHORT_ID_PLACEHOLDER)

  const header = (
    <div
      data-testid="timeline-header"
      className={`relative flex flex-wrap items-center border-b border-ay-b bg-ay-p ${compact ? 'gap-ay-6 px-ay-8 py-ay-6' : 'gap-ay-10 px-ay-16 py-ay-12'}`}
    >
      {/* LtTreePhone: "log" (HUD 10, padding 7/8 is 6/8) where the desktop reads "flight log". */}
      <span className={`font-ay-hud text-ay-t ${compact ? 'text-ay-2xs' : 'text-ay-sm'}`}>{compact ? 'log' : 'flight log'}</span>
      {compact ? null : <span className="font-mono text-ay-xs text-ay-m">{`· ${id} · crew out ${crewOut(run)}`}</span>}
      {/* LtTreeDesk followSt: mono 10.5 (phone 10) in the accent, one line. */}
      {follow.following ? (
        <span data-following="" className={`whitespace-nowrap font-mono text-ay-a ${compact ? 'text-ay-2xs' : 'text-ay-xs'}`}>
          ● following live
        </span>
      ) : null}
      {reducedMotion ? (
        <span data-testid="timeline-motion-reduced" className="font-mono text-ay-2xs text-ay-m">
          motion reduced
        </span>
      ) : null}
    </div>
  )

  const showOlder = events.status === 'success' && (events.olderError != null || events.hasOlder)
  const older = showOlder ? (
    <OlderRow fetching={events.isFetchingOlder} error={events.olderError} onLoad={events.fetchOlder} onRetry={events.retryOlder} />
  ) : null

  let body: ReactNode
  if (events.status === 'pending') body = <TimelineLoading />
  else if (events.status === 'error') body = <TimelineError error={events.error} onRetry={events.retry} onBackToSessions={onBackToSessions} />
  else if (entries.length === 0 && sessionRow === null && !mission)
    // Older pages stay reachable when the loaded ones hold no row (a page of state flips only, ALY-264 AC-03, D-50).
    body = (
      <>
        {older}
        <TimelineEmpty />
      </>
    )
  else {
    const flow = (
      <>
        {older}
        {/* LtTreeDesk list padding 10/16/60, LtTreePhone 8/8/56: the bottom is the jump pill's room (tokens). The top sits on a child: a scroller's own padding keeps a sticky child that far below its edge. */}
        <div
          ref={follow.listRef}
          className={`live-tl-list relative ${compact ? 'live-tl-pill-room-phone px-ay-8' : 'live-tl-pill-room px-ay-16'}`}
        >
          <div className={compact ? 'pt-ay-8' : 'pt-ay-10'}>
            <TrailFoldEpoch.Provider value={follow.trailEpoch}>
              <FlightTree
                run={run}
                specs={specs}
                model={model}
                open={open}
                onToggle={onToggle}
                ctx={{ specs, onOpenKey, compact, motion, riseId, taskNodeCount: taskNodeCount(model), clarity: rowClarity }}
                sessionRow={sessionRow}
                highlightId={follow.highlightId}
                captain={captain === null ? null : { clarity: captain, pinnedRef, onAnswer: follow.showAnswer }}
                finish={clarity?.finish ?? null}
              />
            </TrailFoldEpoch.Provider>
          </div>
        </div>
      </>
    )
    // Phone: every filter tab is a 44 px touch target (ALY-286.10); desktop keeps the 32.
    const touch = compact ? 'live-touch' : undefined
    body =
      taskKeys.length > 0 ? (
        // Manual activation: arrow keys move the focus between tabs, Enter or Space picks (a pick scrolls the tree).
        <Tabs value={tab} onValueChange={onPick} activationMode="manual" className="relative flex flex-col">
          <TabsList variant="pill" aria-label="Filter by task" className={`flex overflow-x-auto ${compact ? 'px-ay-8 pt-ay-8' : 'px-ay-16 pt-ay-10'}`}>
            <TabsTrigger value={ALL} className={touch}>
              all
            </TabsTrigger>
            {taskKeys.map((key) => (
              <TabsTrigger key={key} value={key} className={touch}>
                {key}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={tab} className="flex flex-col">
            {flow}
          </TabsContent>
        </Tabs>
      ) : (
        flow
      )
  }

  return (
    <section
      ref={sectionRef}
      aria-label="Session timeline"
      data-flight-log=""
      tabIndex={-1}
      data-motion={motion ? 'full' : 'reduced'}
      data-density={compact ? 'phone' : 'desk'}
      className={`relative flex flex-col border border-ay-b2 bg-ay-bg ${FOCUS_RING} ${compact ? 'overflow-clip rounded-ay-16' : 'overflow-clip rounded-ay-16 ring-4 ring-inset ring-ay-p'}`}
    >
      {/* LtTreePhone draws no dot layer on the section (the page grid shows around it). */}
      {compact ? null : (
        <>
          <DotGrid size={DOTS_WIDE} tone="b2" className="opacity-50" />
          <DotGrid size={DOTS_FINE} tone="b" className="opacity-50" />
        </>
      )}
      {header}
      {body}
      <span aria-hidden="true" className="h-ay-10" />
      {follow.following ? null : <JumpPill count={follow.newCount} captain={captainSolo} onJump={onJump} compact={compact} />}
    </section>
  )
}

const TimelineBody = memo(TimelineView)

export function Timeline(props: TimelineProps) {
  const { answerShowing, request } = useAnswer()
  return <TimelineBody {...props} requestId={answerShowing ? (request?.id ?? null) : null} />
}
