import { beforeEach, describe, expect, it } from 'vitest'

import { makeLiveRun, makeLiveSpec, makeLiveSubagent } from '@/test/fixtures/live'
import { LIVE_SUBAGENT_ROLES, type LiveRun, type LiveSubagent } from '@/types/live.types'

import { TEAM_COLOURS } from '../art/palette'
import { MARK_COLOURS, TEAM_MARKS_KEY, assignMarks, letterAt, readTeamMarks, writeTeamMarks, type TeamMarks } from '../model/team-marks'
import { buildTeams, panelOrder } from '../model/teams'

// ALY-325 BR-01 to BR-03, BR-05: a session is a team, with a mark that stays, the look of its members and only cleaned, allowed texts.

const at = (s: number) => new Date(Date.UTC(2026, 11, 27, 12) + s * 1000).toISOString()
const run = (id: string, s: number, over: Partial<LiveRun> = {}) => makeLiveRun({ id, startedAt: at(s), role: 'bridge', subagents: [], ...over })
const sub = (id: string, over: Partial<LiveSubagent> = {}) => makeLiveSubagent({ id, agentKey: id, startedAt: at(5), endedAt: null, state: 'running', ...over })
const teamsOf = (runs: LiveRun[], detailed: boolean | null = true, marks: TeamMarks = assignMarks(new Map(), runs)) => buildTeams({ runs, specs: [makeLiveSpec()], marks, detailed })
const memberOf = (over: Partial<LiveSubagent>, detailed: boolean | null = true, role: LiveRun['role'] = 'bridge') => teamsOf([run('r', 0, { role, subagents: [sub('a', over)] })], detailed)[0].crew[0]

describe('marks (BR-02)', () => {
  beforeEach(() => localStorage.clear())

  it('gives letters and colours by first appearance, whatever the order of the snapshot', () => {
    const runs = [run('c', 30), run('a', 10), run('b', 20)]
    const marks = assignMarks(new Map(), runs)
    expect(Object.fromEntries(marks)).toEqual({ a: { colour: 0, letter: 'A' }, b: { colour: 1, letter: 'B' }, c: { colour: 2, letter: 'C' } })
    expect(assignMarks(new Map(), [...runs].reverse())).toEqual(marks)
  })

  it('keeps a mark while the session is there, and gives a freed one to the next', () => {
    const first = assignMarks(new Map(), [run('a', 0), run('b', 1)])
    const next = assignMarks(first, [run('b', 1), run('c', 2)])
    expect(next.get('b')).toEqual(first.get('b'))
    expect(next.has('a')).toBe(false)
    expect(next.get('c')).toEqual({ colour: 0, letter: 'A' })
    expect(assignMarks(next, [run('b', 1), run('c', 2)])).toBe(next)
  })

  it('reuses the least used colour past the last one, with a letter of its own', () => {
    const marks = [...assignMarks(new Map(), Array.from({ length: MARK_COLOURS + 2 }, (_, i) => run(`r${i}`, i))).values()]
    expect(marks.map((mark) => mark.colour)).toEqual([0, 1, 2, 3, 4, 5, 0, 1])
    expect(new Set(marks.map((mark) => mark.letter)).size).toBe(marks.length)
    expect(MARK_COLOURS).toBe(TEAM_COLOURS)
    expect([letterAt(25), letterAt(26)]).toEqual(['Z', 'A2'])
  })

  it('comes back after a reload, and stores ids, colours and letters only', () => {
    const marks = assignMarks(new Map(), [run('a', 0, { label: 'A secret name' })])
    writeTeamMarks(marks)
    expect(readTeamMarks()).toEqual(marks)
    expect(JSON.parse(localStorage.getItem(TEAM_MARKS_KEY)!)).toEqual({ a: { colour: 0, letter: 'A' } })
  })

  it.each(['no json', '[1]', 'null', '{"a":{"colour":9,"letter":"A"}}', '{"a":{"colour":1,"letter":"<b>"}}', '{"a":5}'])('starts anew from %s', (stored) => {
    localStorage.setItem(TEAM_MARKS_KEY, stored)
    expect(readTeamMarks().size).toBe(0)
  })
})

describe('looks (BR-03)', () => {
  it('draws the old ids as the nearest of the seven', () => {
    const looks = Object.fromEntries(LIVE_SUBAGENT_ROLES.map((role) => [role, memberOf({ role }).look]))
    expect(looks).toEqual({
      mothership: 'astronaut', architect: 'pathfinder', strategist: 'pathfinder', dispatcher: 'pathfinder', pilot: 'engineer', watcher: 'inspector', medic: 'inspector',
      copilot: 'inspector', optimizer: 'inspector', shield: 'shield', navigator: 'archivist', recon: 'scout', armorer: 'scout',
    })
  })

  it('gives a helper with no role no hat and no job, and reads a crew name in a Bridge session only', () => {
    expect(memberOf({ role: null, type: 'general-purpose', desc: 'Tidy up' })).toMatchObject({ look: 'astronaut', name: 'general-purpose', job: null })
    expect(memberOf({ role: null, type: 'general-purpose', desc: 'Engineer ALY-1.1 · build' })).toMatchObject({ look: 'engineer', name: 'Engineer' })
    expect(memberOf({ role: null, type: 'general-purpose', desc: 'Engineer ALY-1.1 · build' }, true, 'session').look).toBe('astronaut')
  })

  it('has a Commander for a mission, and an astronaut for a plain session', () => {
    expect(teamsOf([run('r', 0)])[0]).toMatchObject({ leader: 'commander', leaderName: 'Commander' })
    expect(teamsOf([run('r', 0, { role: 'session', binding: null, specKeys: [] })])[0]).toMatchObject({ leader: 'astronaut', leaderName: 'Session' })
  })
})

describe('crew (AC-06, BR-04)', () => {
  it('is one member per agent, by its latest segment', () => {
    const segments = [sub('s0', { agentKey: 'a', segment: 0, state: 'ended', endedAt: at(9) }), sub('s1', { agentKey: 'a', segment: 1, startedAt: at(20) })]
    const { crew } = teamsOf([run('r', 0, { subagents: segments })])[0]
    expect(crew).toHaveLength(1)
    expect(crew[0]).toMatchObject({ agent: 'a', state: 'running', startedAt: Date.parse(at(20)) })
  })

  it('lists who works first, oldest first, then who came back, newest first', () => {
    const subagents = [sub('old', { state: 'ended', endedAt: at(10) }), sub('late', { startedAt: at(30) }), sub('early'), sub('new', { state: 'ended', endedAt: at(20) })]
    expect(teamsOf([run('r', 0, { subagents })])[0].crew.map((member) => member.agent)).toEqual(['early', 'late', 'new', 'old'])
  })

  it('leaves nobody at work in an ended session', () => {
    const [team] = teamsOf([run('r', 0, { state: 'ended', endedAt: at(50), attention: 'needs_you', subagents: [sub('a')] })])
    expect(team).toMatchObject({ ended: true, needsYou: false })
    expect(team.crew[0].state).toBe('lost')
  })
})

describe('texts (BR-05)', () => {
  const said = { desc: 'Pilot: build it', summary: 'All green', trail: { items: [{ at: at(6), text: 'Edit a\u202e file' }], verbs: [], count: 1 } }

  it('says the newest phrase at work and the result after, without the role word', () => {
    expect(memberOf({ ...said, role: 'pilot' }).line).toBe('Edit a file')
    expect(memberOf({ ...said, trail: null, role: 'pilot' }).line).toBe('build it')
    expect(memberOf({ ...said, role: 'pilot', state: 'ended', endedAt: at(9) }).line).toBe('All green')
  })

  it.each([false, null])('says no text of an agent with Detailed Live %s', (detailed) => {
    expect(memberOf({ ...said, role: 'pilot' }, detailed)).toMatchObject({ line: null, job: 'builds code' })
  })
})

describe('the order of the cards (AC-05)', () => {
  const runs = [run('a', 0), run('b', 1), run('c', 2, { state: 'waiting_input', attention: 'needs_you' }), run('d', 3, { state: 'ended', endedAt: at(9) })]

  it('has needs you first and the ended ones last', () => {
    expect(panelOrder(teamsOf(runs), null).map((team) => team.runId)).toEqual(['c', 'a', 'b', 'd'])
  })

  it('moves no card while it is held, and adds what is new at the end', () => {
    expect(panelOrder(teamsOf([...runs, run('e', 4)]), ['a', 'b', 'gone', 'd']).map((team) => team.runId)).toEqual(['a', 'b', 'd', 'c', 'e'])
  })
})
