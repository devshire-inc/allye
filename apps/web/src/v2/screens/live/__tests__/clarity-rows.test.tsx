import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ builds: 0 }))

vi.mock('../model/tree', async (importOriginal) => {
  const real = await importOriginal<typeof import('../model/tree')>()
  return { ...real, buildTree: (input: Parameters<typeof real.buildTree>[0]) => (h.builds++, real.buildTree(input)) }
})

import { LIVE_RUN_UUID, makeLiveRun, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import type { LiveEventsPage, LiveRun, LiveSpec, LiveStep, LiveTaskStatus, LiveTrail } from '@/types/live.types'
import { Timeline } from '../components/Timeline'
import { treeClarity } from '../model/clarity-tree'
import { nodeChips } from '../model/summary'
import { mergeTimeline, type TimelineCrewEntry } from '../model/timeline'
import { buildTree, startingText, STARTING_TEXT, READING_TEXT, type TreeModel } from '../model/tree'
import { HOSTILE_CAP, HOSTILE_PHRASES, expectInert } from './helpers/hostile-phrases'

// ALY-284 AC-09, AC-10, AC-11, AC-54, BR-08, D-02: what a call row says of its task and of its actions, through the
// real merge, tree model and Timeline. The clarity layer is on when Timeline has a `clarity` prop, null included.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const SPEC_KEY = 'ALY-9'
const FIRST = `${SPEC_KEY}.1`
const SECOND = `${SPEC_KEY}.2`
const DOCS = `${SPEC_KEY}.3`
const FIRST_TITLE = 'Wire the first thing'
const SECOND_TITLE = 'Wire the second thing'

const HK = ['Load the pilot skill', 'Read plan.md', 'Find files', 'Update task ALY-9.1', 'Update the mission log']

const bound = { binding: { epic: null, spec: { key: SPEC_KEY, title: 'Nine' }, taskKey: null, source: 'launch' } }
const runOf = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, mode: 'mission', ...bound, ...over })

function specOf(firstTitle = FIRST_TITLE, status: LiveTaskStatus = 'in_progress'): LiveSpec {
  const task = (key: string, title: string, position: number) => ({ key, title, status, blocked: false, position, dependsOn: [] })
  return makeLiveSpec({ key: SPEC_KEY, tasks: [task(FIRST, firstTitle, 0), task(SECOND, SECOND_TITLE, 1), task(DOCS, 'Update documentation', 2)] })
}

function trailOf(texts: readonly string[], count: number | null = texts.length): LiveTrail {
  return { items: texts.map((text, i) => ({ at: at(i + 1), text })), verbs: [{ verb: 'Read', n: texts.length }], count }
}

const step = (key: string, taskKey: string | null, end: number | null, over: Partial<LiveStep> = {}) =>
  makeLiveStep({
    key,
    id: key,
    subId: null,
    agentKey: null,
    role: 'pilot',
    taskKey,
    segment: 0,
    attempt: null,
    state: end === null ? 'running' : 'ended',
    outcome: 'pass',
    outcomeCode: 'pass',
    startedAt: at(0),
    endedAt: end === null ? null : at(end),
    desc: 'Pilot: Dispatch description',
    summary: null,
    next: null,
    checks: null,
    findings: null,
    ...over,
  })

function story(steps: LiveStep[], { over, spec = specOf() }: { over?: Partial<LiveRun>; spec?: LiveSpec } = {}) {
  const run = runOf(over)
  const pages: LiveEventsPage[] = [{ events: [], nextBefore: null, steps }]
  return { run, pages, entries: mergeTimeline({ pages, tail: [], run }), specs: [spec] }
}

type Story = ReturnType<typeof story>

function renderStory(s: Story, { clarity = 'mission', compact = false }: { clarity?: 'mission' | 'none' | 'absent'; compact?: boolean } = {}) {
  const onOpenKey = vi.fn()
  const element = () => {
    const prop = clarity === 'absent' ? {} : { clarity: clarity === 'none' ? null : treeClarity({ run: s.run, entries: s.entries, specs: s.specs, pages: s.pages, detailedLive: true }) }
    return (
      <Timeline
        run={s.run}
        entries={s.entries}
        events={{ pages: s.pages, tail: [], status: 'success', error: null, hasOlder: false, isFetchingOlder: false, olderError: null, fetchOlder: vi.fn(), retry: vi.fn(), retryOlder: vi.fn() }}
        specs={s.specs}
        compact={compact}
        reducedMotion
        onOpenKey={onOpenKey}
        {...prop}
      />
    )
  }
  const { rerender } = render(element())
  return { onOpenKey, rerender: () => rerender(element()) }
}

const callRow = (id: string) => document.querySelector<HTMLElement>(`li[data-kind="call"][data-entry-id="${id}"]`) ?? document.querySelector<HTMLElement>(`li[data-kind="call"][data-row-id="${id}"]`)!
const running = (row: HTMLElement) => row.querySelector<HTMLElement>('[data-trail="running"]')
const phrases = (row: HTMLElement) => [...row.querySelectorAll('[data-phrase] [data-agent-said]')].map((n) => n.textContent)
const crewEntry = (s: Story) => s.entries.find((e): e is TimelineCrewEntry => e.kind === 'crew')!

afterEach(cleanup)

describe('call row task text (AC-09)', () => {
  it.each([false, true])('shows the short key and title in place of the description, running or ended (compact %s)', (compact) => {
    renderStory(story([step('a', FIRST, null), step('b', FIRST, 5, { startedAt: at(1) })]), { compact })
    for (const id of ['a', 'b']) {
      const row = callRow(id)
      expect(row).toHaveTextContent(`9.1 · ${FIRST_TITLE}`)
      expect(row).not.toHaveTextContent('Dispatch description')
    }
  })

  it('keeps the peek on the short key, named by the full key', async () => {
    const { onOpenKey } = renderStory(story([step('a', FIRST, null)]))
    const link = within(callRow('a')).getByRole('button', { name: FIRST })
    expect(link).toHaveTextContent(/^9\.1$/)
    await userEvent.click(link)
    expect(onOpenKey).toHaveBeenCalledWith({ kind: 'task', specKey: SPEC_KEY, taskKey: FIRST }, link)
  })

  it('needs no mission: a null clarity prop still titles the row', () => {
    renderStory(story([step('a', FIRST, null)]), { clarity: 'none' })
    expect(callRow('a')).toHaveTextContent(`9.1 · ${FIRST_TITLE}`)
  })

  it.each([
    ['the task has no node', 'ALY-404.1', specOf()],
    ['the title is empty', FIRST, specOf('  ')],
  ])('falls back to the dispatch description when %s', (_, key, spec) => {
    renderStory(story([step('a', key, null)], { spec }))
    expect(callRow('a')).toHaveTextContent('Dispatch description')
    expect(callRow('a')).toHaveTextContent(key)
    expect(callRow('a')).not.toHaveTextContent('untitled')
  })

  it('leaves a step without a key unchanged', () => {
    renderStory(story([step('a', null, null, { role: 'recon', desc: 'Recon: Map the code' })]))
    const row = callRow('a')
    expect(row).toHaveTextContent('Map the code')
    expect(row.querySelector('[data-key-link], [data-key-text]')).toBeNull()
  })

  it('keeps the row as it was with the layer off', () => {
    renderStory(story([step('a', FIRST, null)]), { clarity: 'absent' })
    expect(callRow('a')).toHaveTextContent('Dispatch description')
    expect(within(callRow('a')).getByRole('button', { name: FIRST })).toHaveTextContent(FIRST)
  })
})

describe('a phrase naming a key changes nothing (AC-09, BR-08, D-02)', () => {
  const NAMING = [`Start task ${SECOND}`, `Update task ${SECOND}`, `Working on ${DOCS} now`]
  // Every task todo: an in-progress task is live anyway, so a phrase naming it would prove nothing.
  // The run trail turns `texts` on: without it no step phrase reaches `clarityOf`.
  const todo = { spec: specOf(FIRST_TITLE, 'todo'), over: { trail: trailOf(['Edit the row']) } }

  function facts(s: Story) {
    const model: TreeModel = buildTree({ run: s.run, entries: s.entries, specs: s.specs, clarity: true })
    const c = treeClarity({ run: s.run, entries: s.entries, specs: s.specs, pages: s.pages, detailedLive: true })
    const placed = model.nodes.map((n) => [n.id, n.rows.filter((r) => r.kind === 'call').map((r) => r.id)])
    const chips = model.nodes.map((n) => [n.id, nodeChips(n, model, false, c?.clarity.live).map((chip) => chip.label)])
    return { placed, chips, live: c?.clarity.live, stage: c?.clarity.stage, current: c?.clarity.current, pips: c?.clarity.pips }
  }

  it('on the trail of a keyless step', () => {
    const plain = story([step('a', null, null, { trail: trailOf(['Edit the row']) })], todo)
    const naming = story([step('a', null, null, { trail: trailOf(['Edit the row', ...NAMING]) })], todo)
    expect(facts(plain)).toMatchObject({ live: [], stage: 'plan' })
    expect(facts(naming)).toEqual(facts(plain))
  })

  it('on the trail of a step on another task', () => {
    const plain = story([step('a', FIRST, null, { trail: trailOf(['Edit the row']) })], todo)
    const naming = story([step('a', FIRST, null, { trail: trailOf(['Edit the row', ...NAMING]) })], todo)
    expect(facts(plain).live).toEqual([FIRST])
    expect(facts(naming)).toEqual(facts(plain))
  })

  it('on the run trail', () => {
    const plain = story([step('a', FIRST, null)], todo)
    const naming = story([step('a', FIRST, null)], { ...todo, over: { trail: trailOf(['Edit the row', ...NAMING]) } })
    expect(facts(plain).live).toEqual([FIRST])
    expect(facts(naming)).toEqual(facts(plain))
  })
})

describe('startingText (AC-10)', () => {
  const entry = (trail: LiveTrail | null, end: number | null = null) => crewEntry(story([step('a', FIRST, end, { trail })]))

  it('says starting with no action, with or without the layer', () => {
    expect(STARTING_TEXT).toBe('▸ starting…')
    expect(startingText(entry(null), true)).toBe(STARTING_TEXT)
    expect(startingText(entry(null), false)).toBe(STARTING_TEXT)
  })

  it('says reading the brief only with the layer and only housekeeping', () => {
    expect(READING_TEXT).toBe('▸ reading the brief…')
    expect(startingText(entry(trailOf(HK)), true)).toBe(READING_TEXT)
    expect(startingText(entry(trailOf(HK)), false)).toBeNull()
    expect(startingText(entry(trailOf([...HK, 'Edit the row'])), true)).toBeNull()
  })

  it('claims nothing of a count-only trail, whose phrases are withheld', () => {
    expect(startingText(entry(trailOf([], 7)), true)).toBeNull()
  })

  it('says nothing once the step ended', () => {
    expect(startingText(entry(null, 5), true)).toBeNull()
    expect(startingText(entry(trailOf(HK), 5), true)).toBeNull()
  })

  it('reaches the rendered row through the Timeline', () => {
    renderStory(story([step('a', FIRST, null, { trail: trailOf(HK) })]))
    expect(callRow('a')).toHaveTextContent('▸ reading the brief…')
    expect(running(callRow('a'))).toBeNull()
  })

  it('does not rebuild the tree for a new clarity object', () => {
    const { rerender } = renderStory(story([step('a', FIRST, null, { trail: trailOf(HK) })]))
    const builds = h.builds
    rerender()
    expect(h.builds).toBe(builds)
  })

  it('stays off with the layer off', () => {
    renderStory(story([step('a', FIRST, null, { trail: trailOf(HK) })]), { clarity: 'absent' })
    expect(callRow('a')).not.toHaveTextContent('reading the brief')
    expect(phrases(callRow('a'))).toEqual(HK.slice(-4))
  })
})

describe('housekeeping leaves the live trail (AC-11)', () => {
  const MIXED = ['Edit the row', 'Read plan.md', 'Run the tests', 'Find files', 'Update the mission log']

  it('leaves the visible trail and the PROGRESS line, and counts in N actions', () => {
    renderStory(story([step('a', FIRST, null, { trail: trailOf(MIXED) })]))
    const row = callRow('a')
    expect(phrases(row)).toEqual(['Edit the row', 'Run the tests'])
    expect(row.querySelector('[data-progress] [data-agent-said]')).toHaveTextContent('Run the tests')
    expect(row).toHaveTextContent('5 actions so far')
    expect(row).toHaveTextContent('progress')
  })

  it('counts only visible phrases in "+k earlier"', () => {
    const texts = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', ...HK]
    renderStory(story([step('a', FIRST, null, { trail: trailOf(texts) })]))
    const row = callRow('a')
    expect(phrases(row)).toEqual(['Three', 'Four', 'Five', 'Six'])
    expect(row).toHaveTextContent('+2 earlier')
    expect(row).toHaveTextContent(`${texts.length} actions so far`)
  })

  it('keeps every phrase in the expanded stored list and the fold count', async () => {
    renderStory(story([step('a', FIRST, 9, { trail: trailOf(MIXED) })]))
    const fold = within(callRow('a')).getByRole('button', { name: /5 actions/ })
    await userEvent.click(fold)
    expect(phrases(callRow('a'))).toEqual(MIXED)
  })

  it('keeps every phrase with the layer off', () => {
    renderStory(story([step('a', FIRST, null, { trail: trailOf(MIXED.slice(-4)) })]), { clarity: 'absent' })
    expect(phrases(callRow('a'))).toEqual(MIXED.slice(-4))
  })

  it('exempts the session row of a session without crew calls (D-09)', () => {
    const s = story([], { over: { trail: trailOf(['Find files', 'Read plan.md']) } })
    renderStory(s, { clarity: 'none' })
    expect(phrases(callRow('session'))).toEqual(['Find files', 'Read plan.md'])
    expect(callRow('session')).not.toHaveTextContent('reading the brief')
  })
})

describe('hostile text stays inert (AC-54)', () => {
  it.each(HOSTILE_PHRASES)('in the running trail: $name', ({ raw, clean }) => {
    renderStory(story([step('a', FIRST, null, { trail: trailOf([raw]) })]))
    expect(phrases(callRow('a'))).toEqual([clean])
    expectInert(callRow('a'))
  })

  it.each(HOSTILE_PHRASES)('in the stored list: $name', async ({ raw, clean }) => {
    renderStory(story([step('a', FIRST, 9, { trail: trailOf([raw]) })]))
    await userEvent.click(within(callRow('a')).getByRole('button', { name: /1 actions/ }))
    expect(phrases(callRow('a'))).toEqual([clean])
    expectInert(callRow('a'))
  })

  it.each(HOSTILE_PHRASES)('in the dispatch description fallback: $name', ({ raw, clean }) => {
    renderStory(story([step('a', 'ALY-404.1', null, { desc: raw })]))
    expect(callRow('a').querySelector('[data-agent-said]')).toHaveTextContent(clean.slice(0, HOSTILE_CAP))
    expectInert(callRow('a'))
  })

  it.each(HOSTILE_PHRASES)('in the task title: $name', ({ raw, clean }) => {
    renderStory(story([step('a', FIRST, null)], { spec: specOf(raw) }))
    const row = callRow('a')
    expect(row).toHaveTextContent(`9.1 · ${clean.length > 120 ? `${clean.slice(0, 120)}…` : clean}`)
    expectInert(row)
  })

  it('does not let hostile text turn into a key link', () => {
    renderStory(story([step('a', null, null, { trail: trailOf([`Start task ${FIRST}`]) })]))
    expect(screen.queryByRole('button', { name: FIRST })).toBeNull()
  })
})
