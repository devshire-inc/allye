import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from 'react'
import { FOCUS_RING } from '@v2/ui/focus'

import { useLiveDuration } from '@/hooks/use-live-clock'
import type { LiveRun } from '@/types/live.types'

import { AgentText } from '../../components/AgentText'
import { AttentionBadge } from '../../components/AttentionBadge'
import { RunningCommand } from '../../components/CallParts'
import { CaptainHeadline } from '../../components/CaptainElapsed'
import { sessionChip, type SessionChipTone } from '../../model/derive'
import { formatDuration, shortKey } from '../../model/format'
import { noteLabel } from '../../model/note-labels'
import type { SpriteSource } from '../art/crew'
import type { ShipPalette } from '../art/palette'
import type { Team, TeamMember } from '../model/teams'
import type { PeekBy } from '../scene/scene'
import { CrewFace } from './CrewFace'

/** The pick of the leader: no agent has it. */
export const LEADER = ''

const TONES: Record<SessionChipTone, string> = { muted: 'text-ay-m', red: 'text-ay-red', warn: 'text-ay-warn', accent: 'text-ay-m' }
/** Faces of a closed card before "+N". */
const FACES_SHOWN = 6

/** One piece per task: done, being worked on, waiting. The pattern says it as well as the colour. */
function Progress({ team }: { team: Team }) {
  const { progress } = team
  if (progress === null) return null
  return (
    <span role="img" aria-label={`${progress.done} of ${progress.total} tasks done`} className="live-ship-bar">
      {progress.pips.map((pip, i) => (
        <i key={i} data-pip={pip} />
      ))}
    </span>
  )
}

const Since = ({ from }: { from: number }) => <>{formatDuration(useLiveDuration(new Date(from).toISOString(), null))}</>

function MemberTime({ member, atMs }: { member: TeamMember; atMs: number | null }) {
  const { state, startedAt, endedAt } = member
  const running = state === 'running'
  return (
    <span className="flex shrink-0 flex-col items-end whitespace-nowrap font-mono text-ay-xs tabular-nums text-ay-m">
      <span>
      <span className="sr-only">{running ? 'since ' : 'took '}</span>
      {!running ? endedAt === null ? '' : formatDuration(Math.max(0, endedAt - startedAt)) : atMs === null ? <Since from={startedAt} /> : formatDuration(Math.max(0, atMs - startedAt))}
      </span>
      {member.command?.state === 'running' ? <RunningCommand atMs={member.command.atMs} /> : null}
    </span>
  )
}

/** What a member does now, or what it brought back; without texts, the fixed words. */
function MemberLine({ member }: { member: TeamMember }) {
  const { state, line, job } = member
  const mark = state === 'returned' ? '✓ ' : state === 'lost' ? 'no report · ' : ''
  return (
    <>
      {mark}
      {line !== null ? <AgentText text={line} /> : (job ?? (state === 'running' ? 'working' : 'returned'))}
    </>
  )
}

interface RowProps {
  face: ReactNode
  name: string
  taskKey?: string | null
  line: ReactNode
  time: ReactNode
  picked: boolean
  muted?: boolean
  onPick(): void
  /** Pointed at with the mouse or the keyboard, or no more. */
  onPeek(on: boolean, by: PeekBy): void
  /** What the row opens to. */
  children?: ReactNode
}

function Row({ face, name, taskKey = null, line, time, picked, muted = false, onPick, onPeek, children }: RowProps) {
  const detailId = useId()
  const peeking = useRef(new Set<PeekBy>())
  const end = useRef(onPeek)
  useEffect(() => {
    end.current = onPeek
  })
  // A row that goes away gets no leave and no blur.
  useEffect(() => {
    const by = peeking.current
    return () => by.forEach((one) => end.current(false, one))
  }, [])
  const peek = (on: boolean, by: PeekBy) => {
    if (on) peeking.current.add(by)
    else peeking.current.delete(by)
    onPeek(on, by)
  }
  return (
    <li data-picked={picked ? '' : undefined} className="live-ship-row flex min-w-ay-0 flex-col rounded-ay-8">
      <button
        type="button"
        aria-expanded={picked}
        aria-controls={picked ? detailId : undefined}
        onClick={onPick}
        onPointerEnter={() => peek(true, 'mouse')}
        onPointerLeave={() => peek(false, 'mouse')}
        onFocus={() => peek(true, 'keyboard')}
        onBlur={() => peek(false, 'keyboard')}
        className={`flex w-full min-w-ay-0 items-center gap-ay-10 rounded-ay-8 p-ay-4 text-left ${FOCUS_RING}`}
      >
        {muted ? <span className="flex opacity-60">{face}</span> : face}
        <span className="flex min-w-ay-0 flex-1 flex-col">
          <span className="flex min-w-ay-0 items-baseline gap-ay-6 text-ay-md font-medium text-ay-t">
            {name}
            {taskKey === null ? null : <span className="font-mono text-ay-2xs font-normal text-ay-m">{shortKey(taskKey)}</span>}
          </span>
          <span className={`text-ay-sm text-ay-m ${picked ? '' : 'truncate'}`}>{line}</span>
        </span>
        {time}
      </button>
      {picked && children !== undefined ? (
        <div id={detailId} className="flex min-w-ay-0 flex-col gap-ay-8 px-ay-8 pb-ay-10 pt-ay-4">
          {children}
        </div>
      ) : null}
    </li>
  )
}

export interface TeamCardProps {
  team: Team
  run: LiveRun
  palette: ShipPalette
  sprites: SpriteSource
  /** The open card is the selected session's, and no other's (AC-07). */
  open: boolean
  /** The picked member of this team; `LEADER` is the Commander. */
  picked: string | null
  /** The time of a replay; null is now. */
  atMs: number | null
  motion: boolean
  onOpen(): void
  onPick(agent: string): void
  /** The member pointed at; null is nobody. */
  onPeek(agent: string | null, by: PeekBy): void
  /** Needs you, or the state of an answer. */
  asking?: ReactNode
  /** Everybody of the selected session, from its events; without it, whom the snapshot holds. */
  crew?: readonly TeamMember[]
  /** Older events are not loaded, so the crew may miss who returned long ago. */
  older?: boolean
  /** What the picked row opens to. */
  details?: ReactNode
  /** Under the crew of the open card: gates, the timeline, the record. */
  footer?: ReactNode
}

/** One session, one card (ALY-325 AC-05, AC-06): its Commander, state, progress and faces; open, who does what since when. */
export function TeamCard({ team, run, palette, sprites, open, picked, atMs, motion, onOpen, onPick, onPeek, asking, crew = team.crew, older = false, details, footer }: TeamCardProps) {
  const nameId = useId()
  const stateId = useId()
  const chip = sessionChip(run, team.clarity?.stageShort)
  const need = team.needsYou
  const running = team.crew.filter((member) => member.state === 'running')
  const note = !need && (run.attention === 'error' || run.attention === 'blocked') ? noteLabel(run.noteCode) : null
  const face = (member: Pick<TeamMember, 'look' | 'face'>) => <CrewFace sprites={sprites} look={member.look} face={member.face} colour={team.colour} />
  const { clarity } = team
  return (
    <section
      aria-labelledby={nameId}
      data-run-id={team.runId}
      data-open={open ? '' : undefined}
      data-need={need ? '' : undefined}
      data-ended={team.ended ? '' : undefined}
      className="live-ship-card flex min-w-ay-0 flex-col gap-ay-10 rounded-ay-12 border bg-ay-p p-ay-10"
      style={{ '--ship-team': palette.teams[team.colour].main } as CSSProperties}
    >
      <button type="button" aria-expanded={open} aria-labelledby={nameId} aria-describedby={stateId} onClick={onOpen} className={`flex w-full min-w-ay-0 items-center gap-ay-10 rounded-ay-8 text-left ${FOCUS_RING}`}>
        <CrewFace sprites={sprites} look={team.leader} face={team.leaderFace} colour={team.colour} size="big" />
        <span className="flex min-w-ay-0 flex-1 flex-col gap-ay-2">
          <span id={nameId} className={`text-ay-base font-semibold text-ay-t ${open ? '' : 'truncate'}`}>
            {team.label}
          </span>
          <span id={stateId} className="flex min-w-ay-0 flex-wrap items-center gap-x-ay-6 font-mono text-ay-xs">
            <span className="live-ship-letter font-ay-hud">
              <span className="sr-only">team </span>
              {team.letter}
            </span>
            <span className={TONES[chip.tone]}>{chip.word}</span>
            {team.pr === null ? null : <span className="text-ay-m">{`PR #${team.pr}`}</span>}
          </span>
        </span>
        {team.progress === null ? null : <span className="shrink-0 font-mono text-ay-sm tabular-nums text-ay-m">{`${team.progress.done}/${team.progress.total}`}</span>}
      </button>
      <Progress team={team} />
      {open || team.ended || clarity?.position == null ? null : (
        <span data-now="" className="truncate font-mono text-ay-xs text-ay-t2">
          {`▸ ${clarity.position}`}
        </span>
      )}
      {need ? null : run.attention === 'error' || run.attention === 'blocked' ? (
        <span className="flex min-w-ay-0 flex-wrap items-center gap-ay-6 text-ay-sm text-ay-t2">
          <AttentionBadge attention={run.attention} />
          {note}
        </span>
      ) : null}
      {open ? asking : null}
      {open ? (
        <>
          <ul aria-label={`Crew of ${team.label}`} className="live-ship-crew m-ay-0 flex min-w-ay-0 list-none flex-col gap-ay-2 p-ay-0">
            <Row
              face={<CrewFace sprites={sprites} look={team.leader} face={team.leaderFace} colour={team.colour} />}
              name={team.leaderName}
              line={
                need ? (
                  'waiting for you'
                ) : !team.ended && clarity !== null && clarity.headline !== null ? (
                  <CaptainHeadline clarity={clarity} motion={motion} atMs={atMs ?? undefined} className="block" />
                ) : (
                  (clarity?.word ?? chip.word)
                )
              }
              time={<MemberTime member={{ state: team.ended ? 'returned' : 'running', startedAt: team.startedAt, endedAt: run.endedAt === null ? null : Date.parse(run.endedAt) } as TeamMember} atMs={atMs} />}
              picked={picked === LEADER}
              onPick={() => onPick(LEADER)}
              onPeek={(on, by) => onPeek(on ? LEADER : null, by)}
            >
              {details}
            </Row>
            {crew.map((member) => (
              <Row
                key={member.agent}
                face={face(member)}
                name={member.name}
                taskKey={member.taskKey}
                line={<MemberLine member={member} />}
                time={<MemberTime member={member} atMs={atMs} />}
                picked={picked === member.agent}
                muted={member.state !== 'running'}
                onPick={() => onPick(member.agent)}
                onPeek={(on, by) => onPeek(on ? member.agent : null, by)}
              >
                {details}
              </Row>
            ))}
            {older ? <li className="px-ay-4 font-mono text-ay-xs text-ay-m">earlier ones are in the timeline</li> : null}
          </ul>
          {footer}
        </>
      ) : running.length === 0 ? null : (
        <span role="img" aria-label={`Crew at work: ${running.map((member) => member.name).join(', ')}`} className="flex flex-wrap items-center gap-ay-6">
          {running.slice(0, FACES_SHOWN).map((member) => (
            <CrewFace key={member.agent} sprites={sprites} look={member.look} face={member.face} colour={team.colour} />
          ))}
          {running.length > FACES_SHOWN ? <span className="font-mono text-ay-xs text-ay-m">{`+${running.length - FACES_SHOWN}`}</span> : null}
        </span>
      )}
    </section>
  )
}
