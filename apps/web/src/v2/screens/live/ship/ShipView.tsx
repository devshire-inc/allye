import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from 'react'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState, IconButton, isNotFoundError } from '@v2/ui'

import { useLiveRunEvents } from '@/hooks/use-live-run-events'
import { useTheme } from '@/hooks/use-theme'
import type { LiveConnectionState, LiveRun, LiveSpec } from '@/types/live.types'

import { useAnswer } from '../answer/answer-context'
import { AnswerSlot } from '../answer/AnswerSlot'
import { AuditEntry } from '../answer/AuditEntry'
import { TreeChip } from '../components/StepChips'
import { useLiveClarity } from '../hooks/use-live-clarity'
import { usePageHidden } from '../hooks/use-offscreen'
import { gateTrail } from '../model/clarity'
import { isEnded } from '../model/derive'
import { captainTrail, mergeTimeline } from '../model/timeline'
import { createSprites } from './art/crew'
import { shipPalette } from './art/palette'
import { NowCard } from './components/NowCard'
import { AskedEarlier, LeaderDetails, LINK, MemberDetails, NeedsYou, SessionStats } from './components/ShipDetail'
import { ShipClockFeed } from './components/ShipClockFeed'
import { ShipLog } from './components/ShipLog'
import { ShipPanel, type OpenCard } from './components/ShipPanel'
import { ShipReplayBar } from './components/ShipReplayBar'
import { ShipScene, type SceneTeams, type ShipSceneHandle } from './components/ShipScene'
import { ShipThemes } from './components/ShipThemes'
import { LEADER } from './components/TeamCard'
import { useNowCard, type NowCardState } from './hooks/use-now-card'
import { actorId, type Actor } from './model/crew-sim'
import { createShipStore } from './model/ship-store'
import { assignMarks, readTeamMarks, writeTeamMarks } from './model/team-marks'
import { buildTeams, modelCrew, replayTeam, type Team } from './model/teams'
import type { PeekBy } from './scene/scene'
import './ship.css'

/** How long after a reconnect or a tab that was away the data still catches up: the refetches come back in any order. */
const SETTLE_MS = 3000
const EVENTS_ERROR = { operation: 'live.events' }
const NO_TEAMS: readonly Team[] = []

/** Room for the button that shows the hidden panel, beside the now card. */
const BESIDE_SESSIONS = 200
const FOOT_HEADING = 'm-ay-0 font-ay-hud text-ay-2xs font-normal uppercase text-ay-a'

/** The two gates of a mission. Met or not is the glyph and the dash as well as the colour. */
const GATES = [
  ['shield', 'SHIELD CLEAR'],
  ['watcher', 'INSPECTOR OK'],
] as const

export type ShipUnavailableReason = 'canvas' | 'chunk'

export interface ShipViewProps {
  runs: readonly LiveRun[]
  specs: readonly LiveSpec[]
  focused: LiveRun | null
  onSelect(runId: string): void
  compact: boolean
  /** Below the shell's desktop breakpoint (D-19). */
  mobile: boolean
  reducedMotion: boolean
  /** A way back to `connected` is a reconnect (AC-39). */
  connection: LiveConnectionState
  /** The safety-net poll of LiveScreen observes it. */
  sectionRef: Ref<HTMLElement>
  /** To the tree, at that node; null is the flight log as it comes. */
  onOpenInTree(nodeId: string | null): void
  /** The ship cannot run: the host goes back to the tree and shows why (AC-43, AC-63). */
  onUnavailable(reason: ShipUnavailableReason): void
}

interface ShipAnswerProps {
  opened: boolean
  onTaken(): void
}

/** The open is spent only here, after the slot's own effect: a sheet mounts its content a commit after it opens. */
function ShipAnswer({ opened, onTaken }: ShipAnswerProps) {
  useEffect(() => {
    if (opened) onTaken()
  }, [opened, onTaken])
  return <AnswerSlot userOpened={opened} />
}

/**
 * The slot of the open card and the owner's open of it (ALY-270 AC-15, AC-18). `setOpened(true)` belongs to the owner's own action,
 * opening the card, never to a request or the needs-you state, and the keyboard moves once per open. An open
 * with nothing showing is used up at once, as `AnswerSlot` documents, so a later request takes no focus. A slot is given only while
 * `showing`.
 */
function useAnswerOpen(showing: boolean) {
  const [opened, setOpened] = useState(false)
  if (opened && !showing) setOpened(false)
  const onTaken = useCallback(() => setOpened(false), [])
  const renderAnswer = showing ? () => <ShipAnswer opened={opened} onTaken={onTaken} /> : undefined
  return { renderAnswer, setOpened }
}

interface Pick {
  runId: string
  /** `LEADER` is the Commander. */
  agent: string
}

/** The colour and letter of every session, kept on this device while the snapshot has it (BR-02). */
function useTeamMarks(runs: readonly LiveRun[]) {
  const [known, setKnown] = useState(readTeamMarks)
  const marks = useMemo(() => assignMarks(known, runs), [known, runs])
  if (marks !== known) setKnown(marks)
  useEffect(() => writeTeamMarks(marks), [marks])
  return marks
}

/** True while what arrives is caught up with, not played: after a reconnect, and after the tab was away (BR-04). */
function useCatchingUp(connected: boolean, hidden: boolean) {
  const catchingUp = useRef(false)
  const away = !connected || hidden
  useLayoutEffect(() => {
    if (away) {
      catchingUp.current = true
      return
    }
    if (!catchingUp.current) return
    const settle = setTimeout(() => {
      catchingUp.current = false
    }, SETTLE_MS)
    return () => clearTimeout(settle)
  }, [away])
  return catchingUp
}

function summaryOf(teams: readonly Team[]): string {
  if (teams.length === 0) return 'The ship is empty.'
  const crew = teams.reduce((n, team) => n + team.crew.filter((member) => member.state === 'running').length, 0)
  const asking = teams.filter((team) => team.needsYou).map((team) => team.label)
  return `The ship: ${teams.length} ${teams.length === 1 ? 'session' : 'sessions'}, ${crew} crew at work.${asking.length === 0 ? '' : ` Needs you: ${asking.join(', ')}.`}`
}

/**
 * The Ship view (ALY-325): one ship for every live session, and a panel with a card for each. The ship and the cards read the snapshot,
 * so they cost no request per session; only the selected session's events are loaded, for its crew's details and, once ended, its
 * replay, which has the ship for itself. The scene plays what changed and runs outside React; this renders on data and picks only.
 */
export function ShipView({ runs, specs, focused, onSelect, compact, mobile, reducedMotion, connection, sectionRef, onOpenInTree, onUnavailable }: ShipViewProps) {
  const [store] = useState(createShipStore)
  const { themeId } = useTheme()
  const palette = useMemo(() => shipPalette(themeId), [themeId])
  const sprites = useMemo(() => createSprites(palette), [palette])
  const detailed = useLiveClarity()
  const marks = useTeamMarks(runs)
  const teams = useMemo(() => buildTeams({ runs, specs, marks, detailed }), [runs, specs, marks, detailed])

  // The selected session: its events make its model.
  const runId = focused?.id ?? null
  const events = useLiveRunEvents(runId)
  const { pages, tail, status } = events
  const entries = useMemo(() => (focused === null ? null : mergeTimeline({ pages, tail, run: focused })), [pages, tail, focused])
  const gated = useMemo(() => (focused === null ? null : gateTrail(captainTrail({ pages, run: focused }), detailed === true)), [pages, focused, detailed])
  const pending = status === 'pending'
  useLayoutEffect(() => store.setData(null), [store, runId, pending])
  useLayoutEffect(() => {
    if (focused === null || entries === null || gated === null || pending) return
    store.setData({ run: focused, entries, specs, clarity: detailed !== null, sessionTrail: gated.trail })
  }, [store, focused, entries, specs, pending, gated, detailed])
  const { model: read, events: applied } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const rate = useSyncExternalStore(store.subscribe, store.getRate)
  // For one render after a switch the store still holds the session before.
  const model = store.getInput()?.run.id === runId ? read : null

  // An ended session has the ship for itself, as it stood at the cursor of its replay; else every live one is aboard.
  // One that ends in the owner's hands stays with the others until the owner opens it again.
  const ended = focused !== null && isEnded(focused)
  const [watched, setWatched] = useState<string | null>(null)
  if (focused !== null && !ended && watched !== focused.id) setWatched(focused.id)
  const replayed = ended && watched !== runId
  const replay = useMemo(() => (replayed && focused !== null && model !== null ? replayTeam(focused, specs, marks, model, detailed) : null), [replayed, focused, specs, marks, model, detailed])
  const aboard = useMemo(() => (replayed ? (replay === null ? NO_TEAMS : [replay]) : teams.filter((team) => !team.ended)), [replayed, replay, teams])

  const connected = connection === 'connected'
  const hidden = usePageHidden()
  const catchingUp = useCatchingUp(connected, hidden)
  const stage = replayed ? `replay:${runId}:${replay === null ? 'loading' : 'ready'}` : 'live'
  const shown = useRef<string | null>(null)
  const [scene, setScene] = useState<SceneTeams>({ teams: aboard, known: aboard, place: true, nowMs: null })
  useLayoutEffect(() => {
    const jumped = store.takeFastForward()
    const place = jumped || shown.current !== stage || (!replayed && catchingUp.current)
    shown.current = stage
    setScene({ teams: aboard, known: replayed ? aboard : teams, place, nowMs: replayed ? null : store.getNow() })
  }, [store, aboard, teams, stage, replayed, catchingUp])

  const [pick, setPick] = useState<Pick | null>(null)
  const [front, setFront] = useState<string | null>(null)
  const picked = pick !== null && pick.runId === runId ? pick.agent : null
  const highlight = front !== null && front === runId && !replayed ? front : null
  const focus = useMemo(() => ({ highlight, selected: runId, picked: picked === null || runId === null ? null : actorId(runId, picked === LEADER ? null : picked) }), [highlight, picked, runId])
  const picture = useRef<ShipSceneHandle>(null)
  // The commands of the crew count in the picture too, with no render.
  useEffect(() => store.onClock(() => picture.current?.setNow(store.getNow() ?? 0)), [store])

  // The answer's states outlive the question (ALY-270 AC-05), and a replay shows none of them: the head is the only present.
  const { answerShowing, available, requests } = useAnswer()
  const atHead = model?.atHead !== false
  const answering = answerShowing && atHead
  const { renderAnswer, setOpened } = useAnswerOpen(answering)

  const openCard = (id: string) => {
    if (id !== runId) {
      setPick(null)
      onSelect(id)
    }
    setWatched(null)
    setFront(id)
    setOpened(true)
  }
  const pickMember = (id: string, agent: string) => {
    if (id !== runId) onSelect(id)
    setFront(id)
    const same = pick !== null && pick.runId === id && pick.agent === agent
    setPick(same ? null : { runId: id, agent })
    if (!same) picture.current?.show(actorId(id, agent === LEADER ? null : agent))
  }
  const peekMember = (id: string, agent: string | null, by: PeekBy) => picture.current?.peek(agent === null ? null : actorId(id, agent === LEADER ? null : agent), by)
  const onScenePick = (actor: Actor | null) => {
    if (actor === null) setPick(null)
    else if (picked !== (actor.agent ?? LEADER) || actor.runId !== runId) pickMember(actor.runId, actor.agent ?? LEADER)
  }
  // The tree has no focus step of its own, and it needs a frame to replace this view; its section is the flight log's fallback.
  const openInTree = (nodeId: string | null) => {
    onOpenInTree(nodeId)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('section[data-flight-log]')?.focus({ preventScroll: true }))
  }

  const unavailable = useRef(onUnavailable)
  useEffect(() => {
    unavailable.current = onUnavailable
  })
  const onSceneUnavailable = useCallback(() => unavailable.current('canvas'), [])
  const [collapsed, setCollapsed] = useState(false)
  /** The control that hid or showed the panel leaves with it: the keyboard goes on from the other one. */
  const [toggled, setToggled] = useState(false)
  const collapse = (next: boolean) => {
    setCollapsed(next)
    setToggled(true)
  }

  const eventsFailure = status === 'error' ? <ErrorState variant="inline" error={events.error} context={EVENTS_ERROR} onRetry={events.retry} retryable={!isNotFoundError(events.error)} /> : null

  const own = replay ?? teams.find((team) => team.runId === runId) ?? null
  let open: OpenCard | null = null
  if (focused !== null && own !== null) {
    const asker = own.leader === 'commander' ? 'the Commander' : 'the session'
    let asking: ReactNode = null
    if (!atHead) asking = own.needsYou ? <AskedEarlier asker={asker} /> : null
    else if (own.needsYou || answering) asking = <NeedsYou who={`${asker} asks`} noteCode={focused.noteCode} motion={!reducedMotion} asking={own.needsYou} answer={renderAnswer?.() ?? null} />
    const call = picked === null ? undefined : model?.calls.get(picked)
    const step = { events: applied, run: focused, specs, compact, motion: !reducedMotion }
    let details: ReactNode = eventsFailure
    if (details === null && model !== null) {
      if (picked === LEADER) details = <LeaderDetails model={model} />
      else if (call !== undefined) details = <MemberDetails key={call.agent} {...step} call={call} clock={model.clock} entries={entries ?? []} onOpenInTree={openInTree} />
    }
    open = {
      runId: focused.id,
      team: own,
      crew: model === null ? undefined : modelCrew(model, detailed === true),
      older: events.hasOlder,
      atMs: ended && model !== null ? model.clock : null,
      asking,
      details: details ?? <span className="font-mono text-ay-xs text-ay-m">loading its steps…</span>,
      footer: (
        <div className="flex min-w-ay-0 flex-col gap-ay-8 border-t border-ay-b pt-ay-10">
          {picked === null ? eventsFailure : null}
          {model === null ? null : (
            <>
              <h3 className={FOOT_HEADING}>mission log</h3>
              <ShipLog model={model} events={applied} phone={mobile} />
              <span className="flex flex-wrap gap-x-ay-8 font-mono text-ay-xs text-ay-m">
                <span>{focused.shortId}</span>
                <SessionStats run={focused} model={model} events={applied} />
              </span>
            </>
          )}
          {own.leader === 'commander' && model !== null ? (
            <span role="group" aria-label="Gates, reported by session" className="flex flex-wrap gap-ay-6">
              {GATES.map(([gate, name]) => (
                <TreeChip key={gate} label={`${model.gates[gate] ? '★' : '○'} ${name}`} tone={model.gates[gate] ? 'ok' : 'muted'} dashed={!model.gates[gate]} />
              ))}
            </span>
          ) : null}
          <span className="flex flex-wrap items-center gap-ay-8">
            <Button variant="secondary" size="sm" className={LINK} onClick={() => openInTree(null)}>
              Open the timeline <span aria-hidden="true">↗</span>
            </Button>
            {/* The record reaches to the end of the session, and a replay shows no future. */}
            {atHead ? <AuditEntry requests={requests} available={available} /> : null}
          </span>
        </div>
      ),
    }
  }

  // A mission's own card over the ship. Time stands on the data once the session has ended, a replay included.
  const [nowState, setNowState] = useNowCard(mobile)
  // Once per press: the card also comes back with every session, and takes no keyboard then.
  const [nowToggled, setNowToggled] = useState(false)
  useEffect(() => setNowToggled(false), [nowState])
  const changeNow = (next: NowCardState) => {
    setNowState(next)
    setNowToggled(true)
  }
  const nowClarity = own === null ? null : (model?.clarity ?? null)
  const nowCard =
    focused === null || own === null || model === null || nowClarity === null ? null : (
      <NowCard
        runId={focused.id}
        clarity={nowClarity}
        atMs={model.atHead && !nowClarity.ended ? undefined : model.clock}
        state={nowState}
        compact={mobile}
        mark={
          <span className="live-ship-letter shrink-0 font-ay-hud text-ay-xs" style={{ '--ship-team': palette.teams[own.colour].main } as CSSProperties}>
            <span className="sr-only">team </span>
            {own.letter}
          </span>
        }
        toggle={
          <IconButton
            key={nowState}
            autoFocus={nowToggled}
            size="sm"
            variant="ghost"
            className="shrink-0 coarse:h-ay-tree-row-touch coarse:w-ay-tree-row-touch"
            aria-expanded={nowState === 'expanded'}
            label={nowState === 'expanded' ? 'Collapse now card' : 'Expand now card'}
            icon={<PixelIcon name={nowState === 'expanded' ? 'minimize' : 'maximize'} size={12} />}
            onClick={() => changeNow(nowState === 'expanded' ? 'collapsed' : 'expanded')}
          />
        }
      />
    )

  const needing = teams.filter((team) => team.needsYou).length
  const showPanel = mobile || !collapsed
  const view = (
    <div key="view" data-replay={replayed ? '' : undefined} data-now={nowCard === null ? undefined : nowState} className={`live-ship-view relative flex min-h-ay-0 min-w-ay-0 flex-1 ${mobile ? 'flex-col' : ''}`}>
      {mobile && nowCard !== null ? <div className="flex shrink-0 px-ay-8 pt-ay-6">{nowCard}</div> : null}
      <ShipScene
        palette={palette}
        scene={scene}
        focus={focus}
        reducedMotion={reducedMotion}
        rate={replayed ? rate : 1}
        controlsAtTop={replayed && !mobile}
        phone={mobile}
        overlay={mobile ? null : nowCard}
        overlayPending={focused !== null && model === null}
        overlayFrom={showPanel ? undefined : BESIDE_SESSIONS}
        summary={summaryOf(aboard)}
        handle={picture}
        onPick={onScenePick}
        onUnavailable={onSceneUnavailable}
      />
      {showPanel ? null : (
        <Button autoFocus variant="secondary" size="sm" className="absolute left-ay-12 top-ay-12 z-10 font-mono" onClick={() => collapse(false)}>
          <PixelIcon name="panelleftopen" />
          {`sessions ${teams.filter((team) => !team.ended).length}`}
          {needing === 0 ? null : <span className="text-ay-warn">{`${needing} need${needing === 1 ? 's' : ''} you`}</span>}
        </Button>
      )}
      {replayed && focused !== null && entries !== null ? <ShipReplayBar key={focused.id} store={store} run={focused} entries={entries} source={events} phone={mobile} /> : null}
    </div>
  )
  const panel = showPanel ? (
    <ShipPanel
      key="panel"
      teams={teams}
      runs={runs}
      open={open}
      picked={picked}
      highlighted={highlight !== null}
      palette={palette}
      sprites={sprites}
      motion={!reducedMotion}
      onOpen={openCard}
      onPick={pickMember}
      onPeek={peekMember}
      onShowAll={() => {
        setFront(null)
        setPick(null)
      }}
      onCollapse={mobile ? undefined : () => collapse(true)}
      focusCollapse={toggled}
    >
      {mobile ? <ShipThemes /> : undefined}
    </ShipPanel>
  ) : null
  // In the order they are seen, for the keyboard and a screen reader.
  return (
    <section ref={sectionRef} data-testid="live-ship" data-layout={mobile ? 'phone' : 'desk'} className="live-ship relative flex h-full min-h-ay-0 w-full">
      <ShipClockFeed store={store} />
      {mobile ? [view, panel] : [panel, view]}
    </section>
  )
}
