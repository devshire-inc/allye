// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { makeLiveRun, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import { LIVE_SUBAGENT_ROLES, type LiveRun, type LiveStep } from '@/types/live.types'

import { replayMoments } from '../../ship/model/replay'
import { eventsFrom } from '../../ship/model/ship-events'
import { buildShipModel } from '../../ship/model/ship-model'
import { crewJob } from '../crew-names'
import { snapshotClarity } from '../clarity-snapshot'
import { whoIsOnTask } from '../derive'
import { crewLabel, withoutRoleWord } from '../format'
import { mergeTimeline, type TimelineCrewEntry } from '../timeline'
import { buildTree } from '../tree'

// ALY-323: one table of names for the flight log and the ship, and the built-in search helper of a Bridge session.

describe('crew names (BR-01, BR-02)', () => {
  it('names every role after a member of the crew of seven', () => {
    const names = Object.fromEntries(LIVE_SUBAGENT_ROLES.map((role) => [role, crewLabel(role, null)]))
    expect(names).toEqual({
      mothership: 'Commander', armorer: 'Scout', recon: 'Scout', architect: 'Pathfinder', strategist: 'Pathfinder', pilot: 'Engineer', copilot: 'Inspector',
      medic: 'Inspector', shield: 'Shield', optimizer: 'Inspector', watcher: 'Inspector', navigator: 'Archivist', dispatcher: 'Pathfinder',
    })
  })

  it('says the job of a crew member only', () => {
    expect(crewJob('pilot')).toBe('builds code')
    for (const role of ['session', 'Explore', '__proto__', null]) expect(crewJob(role)).toBeNull()
  })
})

describe('gates of the ship (AC-01, AC-02)', () => {
  it('names the Inspector in the replay', () => {
    const run = makeLiveRun({ role: 'bridge', subagents: [] })
    const steps = [makeLiveStep({ role: 'watcher', gate: 'WATCHER_APPROVED', taskKey: null })]
    const entries = mergeTimeline({ pages: [{ events: [], nextBefore: null, steps }], tail: [], run })
    expect(replayMoments(eventsFrom({ run, entries, specs: [] })).map((moment) => moment.label)).toContain('Inspector approved')
  })
})

describe('a helper with no role id (AC-05, AC-07, D-02)', () => {
  const helper = (over: Partial<LiveStep> = {}) => makeLiveStep({ role: null, type: 'Explore', taskKey: null, ...over })
  const entriesOf = (run: LiveRun, step = helper()) =>
    mergeTimeline({ pages: [{ events: [], nextBefore: null, steps: [step] }], tail: [], run }).filter((e): e is TimelineCrewEntry => e.kind === 'crew')
  const bridge = makeLiveRun({ role: 'bridge', mode: 'mission', specKeys: ['ALY-2'], subagents: [] })
  const plain = makeLiveRun({ role: 'session', mode: null, specKeys: [], subagents: [] })

  it('is a Scout in a Bridge session: name, sprite and place', () => {
    const entries = entriesOf(bridge)
    expect(entries[0]).toMatchObject({ role: 'recon', roleLabel: 'Scout' })
    const planning = buildTree({ run: bridge, entries, specs: [] }).nodes.find((node) => node.kind === 'planning')
    expect(planning?.rows).toHaveLength(1)
    expect([...buildShipModel({ run: bridge, entries, specs: [] }).calls.values()].map((call) => call.role)).toEqual(['recon'])
  })

  it('stays as it was in a plain session, which never turns into a mission', () => {
    const entries = entriesOf(plain, helper({ taskKey: 'ALY-2.1' }))
    expect(entries[0]).toMatchObject({ role: null, roleLabel: 'explore' })
    expect(buildShipModel({ run: plain, entries, specs: [] }).bridgeRole).toBe('session')
  })

  it('leaves a known role and any other helper alone', () => {
    expect(entriesOf(bridge, helper({ role: 'medic' }))[0]).toMatchObject({ role: 'medic', roleLabel: 'Inspector' })
    expect(entriesOf(bridge, helper({ type: 'general-purpose' }))[0]).toMatchObject({ role: null, roleLabel: 'general-purpose' })
  })

  it.each([
    ['Pathfinder', 'architect'], ['Engineer', 'pilot'], ['Inspector', 'watcher'], ['Shield', 'shield'], ['Archivist', 'navigator'], ['Scout', 'recon'],
  ])('is the %s its description starts with, and drops that word', (name, role) => {
    const [entry] = entriesOf(bridge, helper({ type: 'general-purpose', desc: `${name} ALY-1.2 · build the task` }))
    expect(entry).toMatchObject({ role, roleLabel: name })
    expect(withoutRoleWord(entry.start ?? '', entry.roleLabel)).toBe('ALY-1.2 · build the task')
  })

  it.each([
    'engineer ALY-1.2', 'ENGINEER ALY-1.2', 'Engineers ALY-1.2', 'Engineer: ALY-1.2', ' Engineer ALY-1.2', 'Engineer\u200b ALY-1.2', '<b>Engineer</b> x', 'the Engineer x',
    'Pilot ALY-1.2', 'Commander ALY-1.2', '__proto__ x', 'constructor', '', ' ', null,
  ])('stays a plain helper with the description %j', (desc) => {
    expect(entriesOf(bridge, helper({ type: 'general-purpose', desc }))[0]).toMatchObject({ role: null, roleLabel: 'general-purpose' })
  })

  it('believes a known id, and never the text of a plain session', () => {
    expect(entriesOf(bridge, helper({ role: 'medic', desc: 'Shield ALY-1' }))[0].role).toBe('medic')
    expect(entriesOf(plain, helper({ desc: 'Engineer ALY-1.2' }))[0].role).toBeNull()
  })

  it('reads the description in the snapshot too', () => {
    const trail = { items: [{ at: '2026-10-20T12:00:00.000Z', text: 'Read the spec' }], verbs: [], count: 1 }
    const run = makeLiveRun({ ...bridge, shortId: 'a1b2', state: 'working', trail, subagents: [makeLiveSubagent({ role: null, desc: 'Engineer ALY-2.1 · build', taskKey: 'ALY-2.1' })] })
    expect(whoIsOnTask([run])).toEqual({ 'ALY-2.1': 'engineer · a1b2' })
    expect(snapshotClarity({ run, specs: [makeLiveSpec({ key: 'ALY-2' })], detailedLive: true })?.crewLines.map((line) => line.role)).toEqual(['Engineer'])
  })

  it('is a Scout in the snapshot too: who is on a task, and the crew line of the strip', () => {
    const run = makeLiveRun({ ...bridge, shortId: 'a1b2', state: 'working', trail: { items: [{ at: '2026-10-20T12:00:00.000Z', text: 'Read the spec' }], verbs: [], count: 1 }, subagents: [makeLiveSubagent({ role: null, type: 'Explore', taskKey: 'ALY-2.1' })] })
    expect(whoIsOnTask([run])).toEqual({ 'ALY-2.1': 'scout · a1b2' })
    const crew = snapshotClarity({ run, specs: [makeLiveSpec({ key: 'ALY-2' })], detailedLive: true })?.crewLines
    expect(crew?.map((line) => line.role)).toEqual(['Scout'])
  })
})
