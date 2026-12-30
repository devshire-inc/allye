import type { LiveRun, LiveSpec, LiveSubagent } from '@/types/live.types'

import { clarityTasks, isMissionSession, runPr, stepLine, type Clarity } from '../../model/clarity'
import { snapshotClarity } from '../../model/clarity-snapshot'
import { entryCommand, type CommandState } from '../../model/command-state'
import { CREW, crewJob, crewRole, isKnownRole } from '../../model/crew-names'
import { isEnded, orderRuns, workingOnKey } from '../../model/derive'
import { withoutRoleWord } from '../../model/format'
import { agentText } from '../../model/safe-text'
import { sessionLabel } from '../../model/session-label'
import { safeTaskKey } from '../../model/timeline'
import type { ShipCall, ShipModel } from './ship-model'
import { shipRoleOf, type ShipRoleId } from './ship-roles'
import type { TeamMarks } from './team-marks'

// One session is one team (ALY-325 BR-01). The teams come from the snapshot, for every session at once; the replay of an ended one comes
// from its model at the cursor, in the same shape. Pure: no clock, and every text already cleaned (BR-05).

/** What a crew member looks like (BR-03): the seven roles with art, and an astronaut without a hat for everybody else. */
export type CrewLook = 'commander' | 'pathfinder' | 'engineer' | 'inspector' | 'shield' | 'archivist' | 'scout' | 'astronaut'

const LOOKS: Readonly<Record<ShipRoleId, CrewLook>> = {
  mothership: 'commander',
  architect: 'pathfinder',
  strategist: 'pathfinder',
  dispatcher: 'pathfinder',
  pilot: 'engineer',
  watcher: 'inspector',
  medic: 'inspector',
  copilot: 'inspector',
  optimizer: 'inspector',
  shield: 'shield',
  navigator: 'archivist',
  recon: 'scout',
  armorer: 'scout',
  session: 'astronaut',
}

/** A helper is never a second Commander: the Commander is the session itself. */
const lookOf = (role: ShipRoleId): CrewLook => (role === 'mothership' ? 'astronaut' : LOOKS[role])

export const FACES = 4
/** Who it is, for the skin and the hair: the same person on every device. */
export function faceOf(id: string): number {
  let hash = 0
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) | 0
  return Math.abs(hash) % FACES
}

export type CrewState = 'running' | 'returned' | 'lost'

export interface TeamMember {
  /** The agent id, whatever its segments. */
  agent: string
  look: CrewLook
  face: number
  /** The name shown: a crew name, else the cleaned type of the helper. */
  name: string
  /** Fixed words for what the role does; null for a helper with no role. */
  job: string | null
  taskKey: string | null
  state: CrewState
  startedAt: number
  /** Null while it runs, or when nobody reported the end. */
  endedAt: number | null
  /** What it does, or what it brought back: a cleaned text of the agent, else null. */
  line: string | null
  /** The exact command it runs, or ran last, while it is at work (ALY-270 AC-08). */
  command?: CommandState | null
}

export interface TeamProgress {
  done: number
  total: number
  /** Done, being worked on or waiting, one per task. */
  pips: readonly ('done' | 'live' | 'todo')[]
}

export interface Team {
  runId: string
  colour: number
  letter: string
  label: string
  leader: 'commander' | 'astronaut'
  leaderName: 'Commander' | 'Session'
  leaderFace: number
  state: string
  needsYou: boolean
  ended: boolean
  startedAt: number
  /** Running ones first, oldest first; then the returned ones, newest first. */
  crew: readonly TeamMember[]
  progress: TeamProgress | null
  clarity: Clarity | null
  pr: number | null
}

const time = (iso: string | null): number | null => {
  const t = iso === null ? NaN : Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

const crewOrder = (a: TeamMember, b: TeamMember) =>
  Number(a.state !== 'running') - Number(b.state !== 'running') || (a.state === 'running' ? a.startedAt - b.startedAt : (b.endedAt ?? 0) - (a.endedAt ?? 0)) || (a.agent < b.agent ? -1 : 1)

const helperName = (type: string | null) => agentText(type) ?? 'Helper'

const saidBy = (text: string | null | undefined, name: string): string | null => {
  const clean = agentText(text)
  return clean === null ? null : withoutRoleWord(clean, name)
}

function memberOf(sub: LiveSubagent, run: LiveRun, texts: boolean): TeamMember {
  const role = crewRole(sub.role, sub, run.role)
  const name = isKnownRole(role) ? CREW[role].name : helperName(sub.type)
  const running = sub.state === 'running'
  const said = !texts ? null : running ? (stepLine(sub.trail) ?? saidBy(sub.desc, name)) : (saidBy(sub.summary, name) ?? saidBy(sub.desc, name))
  const agent = sub.agentKey ?? sub.id
  return {
    agent,
    look: lookOf(shipRoleOf(role, sub.type)),
    face: faceOf(agent),
    name,
    job: crewJob(role),
    taskKey: safeTaskKey(sub.taskKey),
    state: running ? 'running' : sub.state === 'lost' ? 'lost' : 'returned',
    startedAt: time(sub.startedAt) ?? 0,
    endedAt: time(sub.endedAt),
    line: said,
    command: running ? entryCommand({ trail: sub.trail, active: true }) : null,
  }
}

/** One member per agent, whatever its segments: its latest one says what it does now. */
function crewOf(run: LiveRun, texts: boolean): TeamMember[] {
  const latest = new Map<string, LiveSubagent>()
  for (const sub of run.subagents) {
    const key = sub.agentKey ?? sub.id
    const held = latest.get(key)
    if (held === undefined || (sub.segment ?? 0) > (held.segment ?? 0) || (sub.segment === held.segment && sub.startedAt > held.startedAt)) latest.set(key, sub)
  }
  return [...latest.values()].map((sub) => memberOf(sub, run, texts)).sort(crewOrder)
}

/** Progress of the spec the session works on; null without one this user can read. */
function progressOf(run: LiveRun, specs: readonly LiveSpec[], clarity: Clarity | null, statusAt?: ShipModel['tasks']): TeamProgress | null {
  if (clarity !== null) return clarity.total === 0 ? null : { done: clarity.done, total: clarity.total, pips: clarity.pips }
  const key = workingOnKey(run)
  const spec = specs.find((candidate) => candidate.key === key)
  const tasks = spec === undefined ? [] : clarityTasks(spec).filter((task) => task.status !== 'cancelled')
  if (tasks.length === 0) return null
  const pips = tasks.map((task) => statusAt?.get(task.key) ?? task.status).map((status) => (status === 'done' ? 'done' : status === 'todo' ? 'todo' : 'live'))
  return { done: pips.filter((pip) => pip === 'done').length, total: tasks.length, pips }
}

/** The tree's rule: a run the plugin reports as `bridge`, or one with a crew member on a task. */
const isMission = (run: LiveRun, specs: readonly LiveSpec[]) => run.role === 'bridge' || (run.subagents.some((sub) => isKnownRole(sub.role) && safeTaskKey(sub.taskKey) !== null) && isMissionSession(run, specs))

function baseOf(run: LiveRun, specs: readonly LiveSpec[], marks: TeamMarks, mission: boolean) {
  const mark = marks.get(run.id) ?? { colour: 0, letter: '?' }
  return {
    runId: run.id,
    ...mark,
    label: sessionLabel(run, specs).text,
    leader: mission ? 'commander' : 'astronaut',
    leaderName: mission ? 'Commander' : 'Session',
    leaderFace: faceOf(run.id),
    startedAt: time(run.startedAt) ?? 0,
    pr: runPr(run.pr),
  } as const
}

export interface TeamsInput {
  runs: readonly LiveRun[]
  specs: readonly LiveSpec[]
  marks: TeamMarks
  /** The Detailed Live setting; null while it is not known, which shows no text. */
  detailed: boolean | null
}

export function buildTeams({ runs, specs, marks, detailed }: TeamsInput): Team[] {
  return orderRuns(runs).map((run) => {
    const ended = isEnded(run)
    const clarity = snapshotClarity({ run, specs, detailedLive: detailed === true })
    return {
      ...baseOf(run, specs, marks, isMission(run, specs)),
      state: ended ? 'ended' : run.state,
      needsYou: !ended && run.attention === 'needs_you',
      ended,
      crew: crewOf(run, detailed === true).map((member) => (ended && member.state === 'running' ? { ...member, state: 'lost' as const, command: null } : member)),
      progress: progressOf(run, specs, clarity),
      clarity,
    }
  })
}

function callMember(call: ShipCall, texts: boolean, now: boolean): TeamMember {
  const { entry } = call
  const known = isKnownRole(call.role)
  const name = entry.roleLabel
  const said = !texts ? null : call.running ? (call.phrase ?? saidBy(entry.start, name)) : (saidBy(entry.result, name) ?? saidBy(entry.start, name))
  return {
    agent: call.agent,
    look: lookOf(call.role),
    face: faceOf(call.agent),
    name,
    job: known ? crewJob(call.role) : null,
    taskKey: call.taskKey,
    state: call.running ? 'running' : entry.lost === true || call.endedAt === null ? 'lost' : 'returned',
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    line: said,
    // A command of the past has no clock to run against.
    command: now && call.running ? entryCommand({ trail: entry.trail, active: true }) : null,
  }
}

/** Every member of a session its event pages know, returned ones included, as it stood at the model's point. */
export const modelCrew = (model: ShipModel, texts: boolean): TeamMember[] => [...model.calls.values()].map((call) => callMember(call, texts, model.atHead && !model.sessionEnded)).sort(crewOrder)

/** The replay of an ended session (AC-09): its team at the cursor. */
export function replayTeam(run: LiveRun, specs: readonly LiveSpec[], marks: TeamMarks, model: ShipModel, detailed: boolean | null): Team {
  const crew = modelCrew(model, detailed === true)
  const clarity = model.clarity ?? null
  return {
    ...baseOf(run, specs, marks, model.bridgeRole === 'mothership'),
    state: model.sessionEnded ? 'ended' : model.needsYou ? 'waiting_input' : 'working',
    needsYou: model.needsYou,
    ended: model.sessionEnded,
    crew,
    progress: progressOf(run, specs, clarity, model.tasks),
    clarity,
    pr: model.pr,
  }
}

/** Needs you first, then the order given; held ids keep their place while the owner's hand is in the panel (AC-05). */
export function panelOrder(teams: readonly Team[], held: readonly string[] | null): Team[] {
  const live = [...teams].sort((a, b) => Number(a.ended) - Number(b.ended) || Number(b.needsYou) - Number(a.needsYou))
  if (held === null) return live
  const byId = new Map(live.map((team) => [team.runId, team]))
  const kept = held.flatMap((id) => byId.get(id) ?? [])
  const known = new Set(held)
  return [...kept, ...live.filter((team) => !known.has(team.runId))]
}
