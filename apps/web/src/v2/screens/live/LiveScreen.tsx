import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from 'react'
import { useSearchParams } from 'react-router-dom'
import { InstallSheet } from '@v2/shell/install/InstallSheet'
import { useInstallAction } from '@v2/shell/install/useInstallAction'
import { DotGrid, toUserError } from '@v2/ui'

import { useDetailedLive } from '@/hooks/use-detailed-live'
import { useHookCredentials } from '@/hooks/use-hook-credentials'
import { useLive } from '@/hooks/use-live'
import { computeServerOffsetMs } from '@/hooks/use-live-clock'
import { useLiveRealtime } from '@/hooks/use-live-realtime'
import { useLiveRunEvents } from '@/hooks/use-live-run-events'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useIsMobile } from '@/hooks/use-mobile'
import { AnswerProvider, useRequestAlert } from './answer/answer-context'
import { PushToggle } from './answer/PushToggle'
import { AttentionAnnouncer } from './components/AttentionAnnouncer'
import { LiveHeader } from './components/LiveHeader'
import { LiveViewToggle } from './components/LiveViewToggle'
import { LiveEmptyState, LiveErrorState, LiveLoadingState, LiveUnpairedState } from './components/LiveStates'
import { FleetStrip } from './components/FleetStrip'
import { KeyPeek } from './components/KeyPeek'
import { SessionCard } from './components/SessionCard'
import { SessionTasks } from './components/SessionTasks'
import { ShipLoader, ShipUnavailableNotice } from './components/ShipLoader'
import { Timeline } from './components/Timeline'
import type { NodeReveal } from './hooks/use-follow'
import { LiveClarityContext, useLiveClarity } from './hooks/use-live-clarity'
import { useElementOffscreen, usePageHidden } from './hooks/use-offscreen'
import { useLiveCompact, useLiveFocus } from './hooks/use-live-view'
import { sessionCardStats, treeClarity } from './model/clarity-tree'
import { isEnded } from './model/derive'
import { clockTime } from './model/format'
import type { OpenKey, PeekTarget } from './model/peek'
import { crewOut, mergeTimeline } from './model/timeline'
import { LIVE_VIEW_PARAM, readStoredLiveView, resolveLiveView, writeStoredLiveView, type LiveViewId } from './model/view'
import type { ShipUnavailableReason } from './ship/ShipView'
import type { LiveRun, LiveSpec } from '@/types/live.types'
import './live-static.css'
import './motion/live-motion.css'

const NO_RUNS: LiveRun[] = []

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

/** The ship branch has no root padding: the header keeps the boards' own. Desktop bar: 16 + 54 + 12 = 82 tall, HUD of layout.test. */
const SHIP_HEADER = { desk: 'px-ay-16 pb-ay-12 pt-ay-16', phone: 'border-b border-ay-b px-ay-12 py-ay-6' } as const

/**
 * Turns off the browser's phone, email and address detection while Live is mounted (ALY-259 AC-25, D-55): agent
 * texts are never auto-linked. The screen adds its own meta tag and removes exactly that one on unmount.
 */
function useNoFormatDetection(): void {
  useEffect(() => {
    const meta = document.createElement('meta')
    meta.name = 'format-detection'
    meta.content = 'telephone=no,email=no,address=no'
    meta.setAttribute('data-live', '')
    document.head.appendChild(meta)
    return () => meta.remove()
  }, [])
}

/**
 * The view of the screen (ALY-267 D-21, AC-43): `?view=`, else the stored choice, else the default of the layout. The param only
 * lasts for the visit, so a choice stores itself and drops it, and it leaves `?session=` alone. The state keeps the choice alive
 * when the storage does not.
 */
function useLiveViewChoice(mobile: boolean) {
  const [params, setParams] = useSearchParams()
  const [stored, setStored] = useState(readStoredLiveView)
  const param = params.get(LIVE_VIEW_PARAM)
  const hasParam = param !== null
  const choose = useCallback(
    (view: LiveViewId) => {
      writeStoredLiveView(view)
      setStored(view)
      if (!hasParam) return
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          next.delete(LIVE_VIEW_PARAM)
          return next
        },
        { replace: true },
      )
    },
    [hasParam, setParams],
  )
  return { view: resolveLiveView(param, stored, mobile), choose }
}

interface OpenPeek {
  target: PeekTarget
  opener: HTMLElement
  /**
   * Where the focus goes when the opener left the DOM meanwhile (ALY-264.16: a call row folds away with its node while
   * the peek is open): the opener's node head, then the flight-log section; never the body.
   */
  fallbacks: HTMLElement[]
}

/** The focus fallbacks of a peek opener: its tree node's head, then the flight-log section (focusable, tabIndex -1). */
function focusFallbacks(opener: HTMLElement): HTMLElement[] {
  const head = opener.closest('li[data-node-id]')?.querySelector<HTMLElement>('button[data-node-head]') ?? null
  const section = opener.closest<HTMLElement>('section[data-flight-log]')
  return [head, section].filter((el): el is HTMLElement => el !== null)
}

/** "Open in the tree" (ALY-267 D-22): a node of one session's flight log, for the tree that is about to mount. */
interface PendingReveal extends NodeReveal {
  runId: string
}

interface SessionViewProps {
  run: LiveRun
  /** Every snapshot run: the key peek lists the sessions on a spec. */
  runs: readonly LiveRun[]
  specs: readonly LiveSpec[]
  compact: boolean
  reducedMotion: boolean
  /** The timeline section, observed by the safety-net poll gate (plan decision c). */
  timelineRef: Ref<HTMLElement>
  /** Clears the selected session (the timeline's 404 "Back to sessions"). */
  onBackToSessions: () => void
  /** Bumped by every strip pick, the selected session included: the flight log follows again (ALY-264 AC-22). */
  pickKey: number
  /** The node "Open in the tree" sent the flight log to (ALY-267 D-22). */
  revealNode: NodeReveal | null
}

/**
 * The selected session's area (ALY-259 BR-02, D-40, plan decision h). Rendered with `key={run.id}`, so a session
 * switch remounts it and resets its state (the tree's manual open states and the task filter included). The run's story is the
 * events query merged with the snapshot (D-54). On desktop the session tasks are the right column beside the flight
 * log (ALY-264 AC-30, LtTreeDesk v149: gap 16, top aligned, 330 wide, hidden without a spec); the phone has none, its
 * tasks live only in the tree (Q-02). The key peek (ALY-259.7, AC-12, AC-24) is held here: one target at a time, a
 * key inside the peek replaces it and keeps the first opener, and on close the focus goes back to that opener.
 */
function SessionView({ run, runs, specs, compact, reducedMotion, timelineRef, onBackToSessions, pickKey, revealNode }: SessionViewProps) {
  const [peek, setPeek] = useState<OpenPeek | null>(null)
  const onOpenKey = useCallback<OpenKey>(
    (target, opener) => setPeek((prev) => (prev ? { ...prev, target } : { target, opener, fallbacks: focusFallbacks(opener) })),
    [],
  )
  const restoreTo = useRef<HTMLElement[]>([])
  const opener = peek?.opener ?? null
  const fallbacks = peek?.fallbacks
  const onClosePeek = useCallback(() => {
    restoreTo.current = opener === null ? [] : [opener, ...(fallbacks ?? [])]
    setPeek(null)
  }, [opener, fallbacks])
  // After the peek unmounts, focus its opener (the primitive has no trigger to return to); a removed opener falls
  // back to its node head, then to the flight-log section, never to the body.
  useEffect(() => {
    if (peek !== null || restoreTo.current.length === 0) return
    const el = restoreTo.current.find((candidate) => candidate.isConnected)
    restoreTo.current = []
    el?.focus()
  }, [peek])
  const events = useLiveRunEvents(run.id)
  const entries = useMemo(() => mergeTimeline({ pages: events.pages, tail: events.tail, run }), [events.pages, events.tail, run])
  // The card's "<calls> crew calls · <actions> actions" from the same merged entries (ALY-264 AC-28).
  const stats = useMemo(() => sessionCardStats(entries, events.pages, run), [entries, events.pages, run])
  const detailed = useLiveClarity()
  const clarity = useMemo(
    () => (detailed === null ? undefined : treeClarity({ run, entries, specs, pages: events.pages, detailedLive: detailed })),
    [run, entries, specs, events.pages, detailed],
  )
  return (
    <>
      <SessionCard run={run} specs={specs} stats={stats} compact={compact} onOpenKey={onOpenKey} clarity={clarity?.clarity} />
      <div data-testid="live-session-columns" className="flex min-w-ay-0 items-start gap-ay-16">
        <div className="flex min-w-ay-0 flex-1 flex-col">
          <Timeline
            run={run}
            entries={entries}
            events={events}
            specs={specs}
            compact={compact}
            reducedMotion={reducedMotion}
            onOpenKey={onOpenKey}
            sectionRef={timelineRef}
            onBackToSessions={onBackToSessions}
            pickKey={pickKey}
            revealNode={revealNode}
            clarity={clarity}
          />
        </div>
        <SessionTasks run={run} specs={specs} compact={compact} onOpenKey={onOpenKey} />
      </div>
      <KeyPeek
        target={peek?.target ?? null}
        run={run}
        runs={runs}
        specs={specs}
        entries={entries}
        compact={compact}
        onOpenKey={onOpenKey}
        onClose={onClosePeek}
      />
    </>
  )
}

/**
 * Live screen (ALY-259 D-40, BR-02): header, the session strip (the only selector, `?session=` sticky by run id)
 * and the selected session's area (session card, then the flight log with the desktop session tasks column), at the
 * board density of the width (ALY-264 AC-30: `data-density` desk or phone); display states loading | error |
 * unpaired | empty | populated and the attention announcer. Reconnecting/offline never replace the data
 * (AC-05): the header shows the connection pill with "as of HH:MM". The old `allye:live:view` choice is
 * never read. With sessions, the Ship view (ALY-267 D-21) replaces everything below the header and fills the content
 * area, so `main` has nothing to scroll; when it cannot run the tree shows under a notice (AC-43, AC-63).
 */
export default function LiveScreen() {
  const isCompact = useLiveCompact()
  const isMobile = useIsMobile()
  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY)
  useNoFormatDetection()
  // ALY-259 plan decision (c): the 10 s safety net runs only while the selected session's timeline is on screen,
  // at every width (useLive adds "runs exist"; the tab focus is TanStack's focusManager).
  const [sessionBody, setSessionBody] = useState<HTMLElement | null>(null)
  const bodyOffscreen = useElementOffscreen(sessionBody)
  // The always-on blinks and accents pause while the tab is hidden (ALY-215 BR-06, D-13).
  const pageHidden = usePageHidden()
  const { data, isError, error, refetch } = useLive({
    pollWhileVisible: !!sessionBody && !bodyOffscreen,
  })
  const { connection, lastFetchedAt } = useLiveRealtime()
  const { alert: requestAlert, isRequestPending } = useRequestAlert()
  const credentials = useHookCredentials()
  // The one read of the setting (ALY-284 C-03); each session's `texts` is decided in `gateTrail`.
  const { value: detailedLive } = useDetailedLive()
  // ALY-215 BR-12: focus is sticky by run id; picks by run id, the URL only for runs with a short id.
  const { focused, focusedId, select, clear } = useLiveFocus(data?.runs ?? NO_RUNS)
  // ALY-264 AC-22: every strip pick (click, tap or Enter), the selected session included, makes the flight log follow
  // again. A counter, so the session view is not remounted (the peek, the reveal queue and the tasks tab stay).
  const [pickKey, setPickKey] = useState(0)
  const onPick = useCallback(
    (runId: string) => {
      select(runId)
      setPickKey((k) => k + 1)
    },
    [select],
  )

  const { view, choose } = useLiveViewChoice(isMobile)
  const [shipFailure, setShipFailure] = useState<ShipUnavailableReason | null>(null)
  // A reveal is for the tree it opens: the toggle and leaving the session drop it, so coming back never replays it.
  const [reveal, setReveal] = useState<PendingReveal | null>(null)
  if (reveal !== null && reveal.runId !== focusedId) setReveal(null)
  const revealSeq = useRef(0)
  const onView = useCallback(
    (next: LiveViewId) => {
      setShipFailure(null)
      setReveal(null)
      choose(next)
    },
    [choose],
  )
  const openTree = useCallback(() => onView('tree'), [onView])
  // Only the view changes: `select` here would write `?session=` in the same tick as `choose` and lose one of the two.
  const openInTree = useCallback(
    (nodeId: string | null) => {
      onView('tree')
      if (nodeId === null || focusedId === null) return
      revealSeq.current += 1
      setReveal({ runId: focusedId, nodeId, seq: revealSeq.current })
    },
    [onView, focusedId],
  )

  const runs = data?.runs ?? NO_RUNS
  const hasRuns = !!data && runs.length > 0
  const waiting = runs.filter((r) => !isEnded(r) && r.state === 'waiting_input').length
  // LtTreeDesk v149 `working`: "sessions N · crew out M", N the sessions of the strip, M the crew out over all of them.
  const crew = runs.reduce((n, r) => n + crewOut(r), 0)

  const shipUp = view === 'ship' && shipFailure === null
  const shipBody = hasRuns && shipUp
  const phoneShip = shipBody && isMobile
  // The notifications entry opens the install sheet on iOS (ALY-275 AC-06); the sheet lives here, beside the header.
  const install = useInstallAction()

  let body
  if (shipBody) {
    body = (
      <div data-testid="live-ship-body" className="min-h-ay-0 flex-1">
        <ShipLoader
          runs={data.runs}
          specs={data.specs}
          focused={focused}
          onSelect={onPick}
          compact={isCompact}
          mobile={isMobile}
          reducedMotion={reducedMotion}
          connection={connection}
          sectionRef={setSessionBody}
          onOpenInTree={openInTree}
          onUnavailable={setShipFailure}
        />
      </div>
    )
  } else if (hasRuns) {
    body = (
      <>
        {view === 'ship' && shipFailure !== null ? <ShipUnavailableNotice reason={shipFailure} onStayOnTree={openTree} /> : null}
        <FleetStrip runs={data.runs} specs={data.specs} focusedId={focusedId} onFocus={onPick} />
        {/* Session area: the card, then the timeline section the poll gate observes (plan decision c). */}
        <div data-testid="live-session-body" className="flex min-w-ay-0 flex-col gap-ay-12">
          {focused ? (
            <SessionView
              key={focused.id}
              run={focused}
              runs={data.runs}
              specs={data.specs}
              compact={isCompact}
              reducedMotion={reducedMotion}
              timelineRef={setSessionBody}
              onBackToSessions={clear}
              pickKey={pickKey}
              revealNode={reveal}
            />
          ) : null}
        </div>
      </>
    )
  } else if (!data && isError) {
    body = <LiveErrorState error={toUserError(error, { operation: 'live.snapshot' })} onRetry={() => void refetch()} />
  } else if (!data || credentials.isPending) {
    body = <LiveLoadingState />
  } else if (credentials.data && credentials.data.length === 0) {
    body = <LiveUnpairedState />
  } else {
    // Paired, or the devices lookup failed: never claim "not paired" without proof.
    body = <LiveEmptyState />
  }

  return (
    <div
      data-testid="live-screen"
      data-connection={connection}
      data-motion-paused={pageHidden ? 'true' : undefined}
      data-compact={isCompact ? '' : undefined}
      data-density={isCompact ? 'phone' : 'desk'}
      className={shipBody ? 'relative isolate flex h-full min-h-ay-0 flex-col overflow-hidden' : 'relative isolate flex flex-col gap-ay-12 p-ay-16'}>
      {/* Page dot grid (Live.dc.html 1087; ALY-215 AC-09): tone b on 22, behind the screen, desktop only; the ship has its own space. */}
      {isCompact || shipBody ? null : <DotGrid page className="-z-10" />}
      {data ? (
        <LiveHeader
          waiting={waiting}
          sessions={runs.length}
          crewOut={crew}
          connection={connection}
          asOf={clockTime(lastFetchedAt)}
          compact={isCompact}
          view={shipBody ? 'ship' : 'tree'}
          viewToggle={<LiveViewToggle value={shipUp ? 'ship' : 'tree'} onChange={onView} tight={phoneShip} />}
          pushSlot={<PushToggle onInstall={() => install.onPress()} />}
          className={shipBody ? SHIP_HEADER[isMobile ? 'phone' : 'desk'] : undefined}
        />
      ) : null}
      {/* Above the session and the view: the decision state outlives a session switch and is shared by ship and tree (ALY-270). */}
      <AnswerProvider
        runId={focusedId}
        agentKind={focused?.agentKind}
        needsYou={focused !== null && !isEnded(focused) && focused.attention === 'needs_you'}
        serverOffsetMs={data && lastFetchedAt !== null ? computeServerOffsetMs(data.serverTime, lastFetchedAt) : 0}>
        <LiveClarityContext.Provider value={detailedLive}>{body}</LiveClarityContext.Provider>
      </AnswerProvider>
      <AttentionAnnouncer runs={runs} requestAlert={requestAlert} isRequestPending={isRequestPending} />
      <InstallSheet {...install.sheetProps} />
    </div>
  )
}
