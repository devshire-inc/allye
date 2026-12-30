import type { CrewPose } from '../art/crew'
import type { CommandState } from '../../model/command-state'
import { ROOMS, roomOf, wayToBridge, type RoomId, type Spot } from './places'
import type { CrewLook, Team, TeamMember } from './teams'

// What the crew does on the ship (ALY-325 BR-04): it moves for what happened in a session and for nothing else. The teams are the
// truth; this only turns the difference between two of them into movement, once, or puts everybody in place without any. No clock, no
// canvas and no React: time comes in through `step`, in seconds.

/** Floor units per second. */
const SPEED = 1.9
/** Beside the Commander, telling. */
const REPORT_S = 2.2
/** A member that returned stays in its room this long (D-06). */
export const REST_S = 20
const CHEER_S = 2.4
const FADE_S = 0.6
/** A change older than this is caught up with, not played. */
export const FRESH_MS = 30_000

export type ActorDoing = 'working' | 'arriving' | 'reporting' | 'telling' | 'going-back' | 'resting' | 'waiting' | 'leaving'

export interface Actor {
  /** `<run>/<agent>`; the leader's agent is empty. */
  readonly id: string
  readonly runId: string
  /** Null for the leader of the team. */
  readonly agent: string | null
  look: CrewLook
  readonly face: number
  room: RoomId
  colour: number
  letter: string
  /** Fixed vocabulary only (BR-05). */
  word: string
  job: string | null
  command: CommandState | null
  x: number
  y: number
  pose: CrewPose
  /** Walks to the left of the picture. */
  left: boolean
  /** 0 to 1, for the fade of who leaves. */
  alpha: number
  doing: ActorDoing
  /** Of its own, so nobody blinks in step. */
  readonly seed: number
}

interface Body extends Actor {
  spot: Spot
  path: Spot[]
  /** Sim time at which the present state is over. */
  until: number
  cheerUntil: number
}

export interface SimUpdate {
  /** Nothing is played: opening, reconnect, a tab that was away, a jump of the replay, reduced motion. */
  place: boolean
  /** The time of the data, to tell a new change from one only caught up with; null plays every change (a replay), Infinity none. */
  nowMs: number | null
  /** The team shown first when a room is full: the highlighted one. */
  front: string | null
}

export interface CrewSim {
  update(teams: readonly Team[], how: SimUpdate): void
  step(seconds: number): void
  /** Everybody to where they are going, at once. */
  settle(): void
  actors(): readonly Actor[]
  /** Members a full room does not show. */
  more(): ReadonlyMap<RoomId, number>
  /** Somebody walks, cheers or fades: the scene needs its full rate. */
  busy(): boolean
}

export const actorId = (runId: string, agent: string | null) => `${runId}/${agent ?? ''}`

const seedOf = (id: string) => [...id].reduce((sum, ch) => (sum * 7 + ch.charCodeAt(0)) % 997, 0) / 100

interface Wanted {
  id: string
  team: Team
  member: TeamMember | null
  room: RoomId
}

export function createCrewSim(): CrewSim {
  const bodies = new Map<string, Body>()
  const asked = new Map<string, boolean>()
  const overflow = new Map<RoomId, number>()
  let t = 0

  const at = (body: Body, [x, y]: Spot) => {
    body.x = x
    body.y = y
  }
  const leaderSpot = (runId: string): Spot | null => bodies.get(actorId(runId, null))?.spot ?? null

  const leave = (body: Body, place: boolean) => {
    if (place) {
      bodies.delete(body.id)
      return
    }
    if (body.doing === 'leaving') return
    body.doing = 'leaving'
    body.pose = 'idle'
    body.path = []
    body.until = t + FADE_S
  }

  const work = (body: Body) => {
    body.doing = 'working'
    body.pose = 'work'
    body.path = []
    body.alpha = 1
    at(body, body.spot)
  }

  const walk = (body: Body, path: readonly Spot[], doing: ActorDoing) => {
    body.path = [...path]
    body.pose = 'walk'
    body.doing = doing
    body.alpha = 1
  }

  const returned = (body: Body) => walk(body, wayToBridge(body.room, body.spot, leaderSpot(body.runId)), 'reporting')

  function arrive(body: Body) {
    if (body.doing === 'reporting') {
      body.doing = 'telling'
      body.pose = 'idle'
      body.left = false
      body.until = t + REPORT_S
    } else if (body.doing === 'going-back') {
      body.doing = 'resting'
      body.pose = 'idle'
      body.until = t + REST_S
    } else work(body)
  }

  /** The places of a room go to the teams that need the owner, then the one in front, then the oldest member; who has one keeps it. */
  function seat(wanted: readonly Wanted[], front: string | null): Map<string, Spot> {
    const seats = new Map<string, Spot>()
    const byRoom = new Map<RoomId, Wanted[]>()
    for (const one of wanted) byRoom.set(one.room, [...(byRoom.get(one.room) ?? []), one])
    overflow.clear()
    for (const [room, all] of byRoom) {
      const { spots } = ROOMS[room]
      const since = ({ member, team }: Wanted) => member?.startedAt ?? team.startedAt
      const first = [...all].sort(
        (a, b) => Number(b.team.needsYou) - Number(a.team.needsYou) || Number(b.team.runId === front) - Number(a.team.runId === front) || since(a) - since(b) || (a.id < b.id ? -1 : 1),
      )
      if (first.length > spots.length) overflow.set(room, first.length - spots.length)
      const shown = first.slice(0, spots.length)
      const free = new Set(spots)
      for (const { id } of shown) {
        const held = bodies.get(id)
        if (held === undefined || held.doing === 'leaving' || !free.has(held.spot)) continue
        seats.set(id, held.spot)
        free.delete(held.spot)
      }
      for (const { id } of shown) {
        if (seats.has(id)) continue
        const spot = free.values().next().value as Spot
        seats.set(id, spot)
        free.delete(spot)
      }
    }
    return seats
  }

  function dress(body: Body, { team, member, room }: Wanted) {
    body.look = member?.look ?? team.leader
    body.room = room
    body.colour = team.colour
    body.letter = team.letter
    body.word = member === null ? team.leaderName : member.job === null ? 'Helper' : member.name
    body.job = member?.job ?? null
    body.command = member?.command ?? null
  }

  function create(one: Wanted, spot: Spot): Body {
    const { id, team, member, room } = one
    const body: Body = {
      id,
      runId: team.runId,
      agent: member?.agent ?? null,
      look: member?.look ?? team.leader,
      face: member?.face ?? team.leaderFace,
      room,
      colour: team.colour,
      letter: team.letter,
      word: '',
      job: null,
      command: null,
      x: spot[0],
      y: spot[1],
      pose: 'work',
      left: false,
      alpha: 1,
      doing: 'working',
      seed: seedOf(id),
      spot,
      path: [],
      until: 0,
      cheerUntil: 0,
    }
    dress(body, one)
    bodies.set(id, body)
    return body
  }

  function update(teams: readonly Team[], { place, nowMs, front }: SimUpdate) {
    const fresh = (at: number | null) => nowMs === null || (at !== null && nowMs - at <= FRESH_MS)
    const known = new Set([...bodies.values()].map((body) => body.runId))
    const wanted: Wanted[] = []
    const members = new Map<string, TeamMember>()
    for (const team of teams) {
      wanted.push({ id: actorId(team.runId, null), team, member: null, room: 'bridge' })
      for (const member of team.crew) {
        const id = actorId(team.runId, member.agent)
        members.set(id, member)
        const held = bodies.get(id)
        // A returned member keeps its place only while it tells or rests; nobody comes aboard after the end.
        const aboard = held !== undefined && held.doing !== 'leaving'
        const reports = member.state === 'returned' && !place && aboard && (held.doing !== 'working' || fresh(member.endedAt))
        if (member.state === 'running' || reports) wanted.push({ id, team, member, room: roomOf(member.look) })
      }
    }
    const seats = seat(wanted, front)

    for (const body of [...bodies.values()]) if (!seats.has(body.id)) leave(body, place)
    for (const one of wanted) {
      const spot = seats.get(one.id)
      if (spot === undefined) continue
      const { team, member } = one
      let body = bodies.get(one.id)
      if (body === undefined || body.doing === 'leaving') {
        const came = !place && member !== null && known.has(team.runId) && fresh(member.startedAt)
        body = create(one, spot)
        if (came) {
          const way = wayToBridge(body.room, spot, leaderSpot(team.runId)).reverse()
          at(body, way[0])
          walk(body, [...way.slice(1), spot], 'arriving')
        }
      }
      dress(body, one)
      const moved = body.spot !== spot
      body.spot = spot
      if (member === null) continue
      const ends = member.state !== 'running'
      if (ends && (body.doing === 'working' || body.doing === 'arriving')) returned(body)
      else if (!ends && body.doing !== 'working' && body.doing !== 'arriving') walk(body, [spot], 'arriving')
      else if (moved && body.doing === 'working') walk(body, [spot], 'arriving')
      if (place) work(body)
    }

    for (const team of teams) {
      const leader = bodies.get(actorId(team.runId, null))
      const before = asked.get(team.runId)
      asked.set(team.runId, team.needsYou)
      // Without a place it is on its way off.
      if (leader === undefined || !seats.has(leader.id)) continue
      const answered = before === true && !team.needsYou && !team.ended && (team.state === 'working' || team.state === 'started')
      if (answered && !place) for (const body of bodies.values()) if (body.runId === team.runId && body.doing !== 'leaving') body.cheerUntil = t + CHEER_S
      leader.doing = team.needsYou ? 'waiting' : 'working'
      leader.pose = team.needsYou ? 'call' : 'work'
      at(leader, leader.spot)
    }
    const present = new Set(teams.map((team) => team.runId))
    for (const runId of [...asked.keys()]) if (!present.has(runId)) asked.delete(runId)
  }

  function move(body: Body, seconds: number) {
    let way = SPEED * seconds
    while (body.path.length > 0 && way > 0) {
      const [x, y] = body.path[0]
      const dx = x - body.x
      const dy = y - body.y
      const far = Math.hypot(dx, dy)
      if (far > 0) body.left = dx - dy < 0
      if (far > way) {
        body.x += (dx / far) * way
        body.y += (dy / far) * way
        return
      }
      at(body, [x, y])
      way -= far
      body.path.shift()
    }
    if (body.path.length === 0) arrive(body)
  }

  function step(seconds: number) {
    t += seconds
    for (const body of [...bodies.values()]) {
      if (body.doing === 'leaving') {
        body.alpha = Math.max(0, (body.until - t) / FADE_S)
        if (body.alpha === 0) bodies.delete(body.id)
        continue
      }
      if (body.path.length > 0) {
        move(body, seconds)
        continue
      }
      if (body.doing === 'telling' && t >= body.until) walk(body, [...wayToBridge(body.room, body.spot, leaderSpot(body.runId)).reverse().slice(1), body.spot], 'going-back')
      else if (body.doing === 'resting' && t >= body.until) leave(body, false)
      if (body.path.length > 0) continue
      const rest: CrewPose = body.doing === 'waiting' ? 'call' : body.doing === 'working' ? 'work' : 'idle'
      body.pose = t < body.cheerUntil && body.doing !== 'waiting' ? 'cheer' : rest
    }
  }

  return {
    update,
    step,
    settle() {
      for (const body of [...bodies.values()]) {
        body.cheerUntil = 0
        if (body.doing === 'leaving' || body.doing === 'reporting' || body.doing === 'telling' || body.doing === 'going-back' || body.doing === 'resting') bodies.delete(body.id)
        else if (body.agent === null) at(body, body.spot)
        else work(body)
      }
    },
    actors: () => [...bodies.values()],
    more: () => overflow,
    busy: () => [...bodies.values()].some((body) => body.path.length > 0 || body.doing === 'leaving' || t < body.cheerUntil),
  }
}
