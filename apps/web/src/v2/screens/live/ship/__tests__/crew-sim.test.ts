// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { FRESH_MS, REST_S, actorId, createCrewSim, type SimUpdate } from '../model/crew-sim'
import { iso } from '../art/cruiser'
import { ROOMS, roomOf, wayToBridge, type Spot } from '../model/places'
import type { CrewLook, Team, TeamMember } from '../model/teams'

// ALY-325 AC-01 to AC-03, BR-04: movement comes from a change between two states of the teams, once, and from nothing else.

const NOW = 1_800_000_000_000
const member = (agent: string, over: Partial<TeamMember> = {}): TeamMember => ({ agent, look: 'engineer', face: 0, name: 'Engineer', job: 'builds code', taskKey: null, state: 'running', startedAt: NOW, endedAt: null, line: null, ...over })
const team = (runId: string, crew: TeamMember[] = [], over: Partial<Team> = {}): Team => ({
  runId, colour: 0, letter: 'A', label: runId, leader: 'commander', leaderName: 'Commander', leaderFace: 0, state: 'working', needsYou: false, ended: false, startedAt: NOW - 60_000,
  crew, progress: null, clarity: null, pr: null, ...over,
})
const LIVE: SimUpdate = { place: false, nowMs: NOW, front: null }
const PLACED: SimUpdate = { ...LIVE, place: true }
const back = (at = NOW) => ({ state: 'returned' as const, endedAt: at })

function ship() {
  const sim = createCrewSim()
  const of = (runId: string, agent: string | null) => sim.actors().find((actor) => actor.id === actorId(runId, agent))
  const run = (seconds: number) => {
    for (let i = 0; i < seconds * 20; i += 1) sim.step(0.05)
  }
  return { sim, of, run }
}

describe('who is aboard (AC-01, AC-02)', () => {
  it('has every Commander on one bridge and the crew of all teams in one room per role', () => {
    const { sim } = ship()
    sim.update([team('r1', [member('a'), member('s', { look: 'scout' })]), team('r2', [member('b')], { colour: 1 })], PLACED)
    const rooms = Object.fromEntries(sim.actors().map((actor) => [actor.id, actor.room]))
    expect(rooms).toEqual({ 'r1/': 'bridge', 'r2/': 'bridge', 'r1/a': 'engineer', 'r2/b': 'engineer', 'r1/s': 'scout' })
    const spots = sim.actors().map((actor) => `${actor.x},${actor.y}`)
    expect(new Set(spots).size).toBe(spots.length)
  })

  it('counts who has no place, and gives the places to who needs the owner, then the team in front', () => {
    const { sim, of } = ship()
    const full = team('full', Array.from({ length: 6 }, (_, i) => member(`f${i}`, { startedAt: NOW - 1000 + i })))
    const late = team('late', [member('x')])
    sim.update([full, late], PLACED)
    expect(sim.more()).toEqual(new Map([['engineer', 1]]))
    expect(of('late', 'x')).toBeUndefined()
    sim.update([full, late], { ...PLACED, front: 'late' })
    expect(of('late', 'x')).toBeDefined()
    expect(of('full', 'f5')).toBeUndefined()
    sim.update([full, { ...late, needsYou: true, state: 'waiting_input' }], PLACED)
    expect(of('late', 'x')).toBeDefined()
  })

  it('takes a Commander off a full bridge, and never puts two on one place', () => {
    const { sim, of, run } = ship()
    const places = ROOMS.bridge.spots.length
    const teams = Array.from({ length: places + 1 }, (_, i) => team(`r${i}`, [], { startedAt: NOW - 60_000 + i }))
    sim.update(teams, PLACED)
    const last = teams.at(-1)!
    expect(of(last.runId, null)).toBeUndefined()
    sim.update([...teams.slice(0, -1), { ...last, needsYou: true, state: 'waiting_input' }], LIVE)
    run(2)
    expect(of(last.runId, null)?.doing).toBe('waiting')
    expect(sim.actors()).toHaveLength(places)
    expect(new Set(sim.actors().map((actor) => `${actor.x},${actor.y}`)).size).toBe(places)
  })

  it('gives the Commander its hat when a session becomes a mission, and a helper its room when its role comes', () => {
    const { sim, of } = ship()
    sim.update([team('r', [member('a', { look: 'astronaut' })], { leader: 'astronaut', leaderName: 'Session' })], PLACED)
    sim.update([team('r', [member('a', { look: 'scout' })])], LIVE)
    expect(of('r', null)?.look).toBe('commander')
    expect(of('r', 'a')).toMatchObject({ look: 'scout', room: 'scout' })
  })

  it('plays no arrival for who gets a place because its team came to the front', () => {
    const { sim, of } = ship()
    const full = team('full', Array.from({ length: 5 }, (_, i) => member(`f${i}`, { startedAt: NOW - 1000 + i })))
    const late = team('late', [member('x')])
    sim.update([full, late], PLACED)
    sim.update([full, late], { place: false, nowMs: Infinity, front: 'late' })
    expect(of('late', 'x')?.doing).toBe('working')
  })

  it('keeps everybody else in place when one leaves', () => {
    const { sim, of } = ship()
    sim.update([team('r', [member('a'), member('b'), member('c')])], PLACED)
    const before = [of('r', 'b')!.x, of('r', 'c')!.x]
    sim.update([team('r', [member('b'), member('c')])], LIVE)
    expect([of('r', 'b')!.x, of('r', 'c')!.x]).toEqual(before)
  })
})

describe('what is played (AC-03, BR-04)', () => {
  it('walks a new member from its Commander to its room, once', () => {
    const { sim, of, run } = ship()
    sim.update([team('r')], PLACED)
    sim.update([team('r', [member('a')])], LIVE)
    expect(of('r', 'a')).toMatchObject({ doing: 'arriving', pose: 'walk' })
    expect(of('r', 'a')!.x).toBeGreaterThan(17)
    run(12)
    expect(of('r', 'a')).toMatchObject({ doing: 'working', pose: 'work' })
    const [x, y] = [of('r', 'a')!.x, of('r', 'a')!.y]
    sim.update([team('r', [member('a')])], LIVE)
    run(5)
    expect(of('r', 'a')).toMatchObject({ x, y, doing: 'working' })
    expect(sim.busy()).toBe(false)
  })

  it('walks a member that returned to its Commander, back to rest, and off the ship', () => {
    const { sim, of, run } = ship()
    sim.update([team('r', [member('a')])], PLACED)
    const commander = of('r', null)!
    sim.update([team('r', [member('a', back())])], LIVE)
    const seen = new Set<string>()
    let nearest = Infinity
    for (let i = 0; i < 20 * 24 && of('r', 'a')!.doing !== 'resting'; i += 1) {
      sim.step(0.05)
      const actor = of('r', 'a')!
      seen.add(actor.doing)
      if (actor.doing === 'telling') nearest = Math.min(nearest, Math.hypot(actor.x - commander.x, actor.y - commander.y))
    }
    expect([...seen]).toEqual(['reporting', 'telling', 'going-back', 'resting'])
    expect(nearest).toBeLessThan(2)
    sim.update([team('r', [member('a', back())])], LIVE)
    expect(of('r', 'a')!.doing).toBe('resting')
    run(REST_S + 1)
    expect(of('r', 'a')).toBeUndefined()
    sim.update([team('r', [member('a', back())])], LIVE)
    expect(of('r', 'a')).toBeUndefined()
  })

  it('sends a resumed member back to work, from wherever it is', () => {
    const { sim, of, run } = ship()
    sim.update([team('r', [member('a')])], PLACED)
    sim.update([team('r', [member('a', back())])], LIVE)
    run(3)
    sim.update([team('r', [member('a')])], LIVE)
    expect(of('r', 'a')!.doing).toBe('arriving')
    run(12)
    expect(of('r', 'a')!.doing).toBe('working')
  })

  it.each([
    ['nobody heard of again', [member('a', { state: 'lost' })]],
    ['gone from the snapshot', []],
    ['back long ago', [member('a', back(NOW - FRESH_MS - 1))]],
  ])('lets a member %s leave without a walk', (_, crew) => {
    const { sim, of, run } = ship()
    sim.update([team('r', [member('a')])], PLACED)
    sim.update([team('r', crew)], LIVE)
    expect(of('r', 'a')).toMatchObject({ doing: 'leaving', pose: 'idle' })
    run(1)
    expect(of('r', 'a')).toBeUndefined()
  })

  it('waves while the server says the owner is needed', () => {
    const { sim, of } = ship()
    sim.update([team('r', [], { needsYou: true, state: 'waiting_input' })], LIVE)
    sim.step(0.05)
    expect(of('r', null)).toMatchObject({ doing: 'waiting', pose: 'call' })
    sim.update([team('r')], LIVE)
    expect(of('r', null)!.doing).toBe('working')
  })

  const cheers = (after: Partial<Team>, how = LIVE) => {
    const { sim, run } = ship()
    sim.update([team('r', [member('a')], { needsYou: true, state: 'waiting_input' })], PLACED)
    sim.update([team('r', [member('a')], after)], how)
    sim.step(0.05)
    const poses = sim.actors().map((actor) => actor.pose)
    run(3)
    expect(sim.actors().map((actor) => actor.pose)).not.toContain('cheer')
    return poses
  }

  it('cheers once when the session works again', () => {
    expect(cheers({})).toEqual(['cheer', 'cheer'])
  })

  it.each<[string, Partial<Team>, SimUpdate]>([
    ['ended', { ended: true, state: 'ended' }, LIVE],
    ['broke', { state: 'error' }, LIVE],
    ['was only caught up with', {}, PLACED],
  ])('has nothing to cheer when it %s', (_, after, how) => {
    expect(cheers(after, how)).not.toContain('cheer')
  })
})

describe('what is only put in place (BR-04)', () => {
  it('plays nothing on the first sight of a session, nor for a member that started long ago', () => {
    const { sim, of } = ship()
    sim.update([team('r', [member('a')])], LIVE)
    expect(of('r', 'a')!.doing).toBe('working')
    sim.update([team('r', [member('a'), member('b', { startedAt: NOW - FRESH_MS - 1 })])], LIVE)
    expect(of('r', 'b')!.doing).toBe('working')
    expect(sim.busy()).toBe(false)
  })

  it('takes who returned off, and puts who walks at its place', () => {
    const { sim, of } = ship()
    sim.update([team('r', [member('b')])], PLACED)
    sim.update([team('r', [member('a'), member('b')])], LIVE)
    sim.update([team('r', [member('a'), member('b', back())])], PLACED)
    expect(of('r', 'a')).toMatchObject({ doing: 'working' })
    expect(of('r', 'b')).toBeUndefined()
    expect(sim.busy()).toBe(false)
  })

  it('settles whatever was on its way', () => {
    const { sim, of } = ship()
    sim.update([team('r', [member('b')])], PLACED)
    sim.update([team('r', [member('a'), member('b', back())])], LIVE)
    sim.settle()
    expect(of('r', 'a')!.doing).toBe('working')
    expect(of('r', 'b')).toBeUndefined()
    expect(sim.busy()).toBe(false)
  })

  it('plays every change of a replay, whose events are old', () => {
    const { sim, of } = ship()
    const old = NOW - 86_400_000
    sim.update([team('r')], { ...PLACED, nowMs: null })
    sim.update([team('r', [member('a', { startedAt: old })])], { ...LIVE, nowMs: null })
    expect(of('r', 'a')!.doing).toBe('arriving')
  })
})

describe('the words of a name (BR-05)', () => {
  it('are fixed ones, also for a helper whose type the session chose', () => {
    const { sim, of } = ship()
    sim.update([team('r', [member('a', { name: 'my-secret-type', job: null, look: 'astronaut' })])], PLACED)
    expect(of('r', 'a')).toMatchObject({ word: 'Helper', job: null })
  })
})

describe('places (AC-02)', () => {
  it('has the places of the spec', () => {
    const places = Object.fromEntries(Object.entries(ROOMS).map(([room, { spots }]) => [room, spots.length]))
    expect(places).toEqual({ scout: 4, pathfinder: 4, shield: 4, archivist: 4, engineer: 6, inspector: 5, corridor: 6, bridge: 8 })
  })

  it('goes through the door of the room to the bridge', () => {
    for (const look of ['scout', 'pathfinder', 'shield', 'archivist', 'engineer', 'inspector', 'astronaut'] satisfies CrewLook[]) {
      const room = roomOf(look)
      const way = wayToBridge(room, ROOMS[room].spots[0], [19.3, 1.6])
      expect(way[0]).toEqual(ROOMS[room].door ?? [ROOMS[room].spots[0][0], 6])
      expect(way.at(-1)![0]).toBeCloseTo(18.45)
    }
  })

  // A head with its hat is 24 wide, and somebody 26 further down covers only the body.
  const covered = (a: Spot, b: Spot) => {
    const [ax, ay] = iso(...a)
    const [bx, by] = iso(...b)
    return Math.abs(ax - bx) < 24 && Math.abs(ay - by) < 26
  }

  it('hides nobody behind another, in a full ship too', () => {
    const all = Object.entries(ROOMS).flatMap(([room, { spots }]) => spots.map((spot, i) => ({ name: `${room} ${i}`, spot })))
    const hidden = all.flatMap((a, i) => all.slice(i + 1).filter((b) => covered(a.spot, b.spot)).map((b) => `${a.name} and ${b.name}`))
    expect(hidden).toEqual([])
  })

  it('reports beside the Commander, not behind', () => {
    for (const spot of ROOMS.bridge.spots) expect(covered(wayToBridge('scout', ROOMS.scout.spots[0], spot).at(-1)!, spot)).toBe(false)
  })
})
