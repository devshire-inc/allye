// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/services/api'
import { liveService } from '@/services/live.service'
import type { LiveEventsPage, LiveRun, LiveSnapshot } from '@/types/live.types'
import { nodeChips, nodeStatus } from '../summary'
import { mergeTimeline, timelineView } from '../timeline'
import { buildTree, type TreeNode, type TreeRow } from '../tree'
import { missionEventsPage, missionSnapshot, MISSION_RUN_ID } from './session-mission.fixture'

// Regression: a real mission reported as `session` put every step in "Other". The fixture
// is the raw API shape, scrubbed, and goes through the real service parse, the timeline merge and the tree.

vi.mock('@/services/api', () => {
  const api = { get: vi.fn() }
  return { api, default: api }
})

async function load(raw: { snapshot?: (s: ReturnType<typeof missionSnapshot>) => void; steps?: (page: ReturnType<typeof missionEventsPage>) => void } = {}) {
  const body = missionSnapshot()
  const pageBody = missionEventsPage()
  raw.snapshot?.(body)
  raw.steps?.(pageBody)
  vi.mocked(api.get).mockImplementation(async (url: string) => ({ data: { data: url === '/api/live' ? body : pageBody } }) as never)
  const snapshot: LiveSnapshot = await liveService.getSnapshot()
  const page: LiveEventsPage = await liveService.getRunEvents(MISSION_RUN_ID)
  const run = snapshot.runs[0] as LiveRun
  const entries = timelineView(mergeTimeline({ pages: [page], tail: [], run })).rows
  return { run, model: buildTree({ run, entries, specs: snapshot.specs }) }
}

const roles = (node: TreeNode | undefined) =>
  (node?.rows ?? []).flatMap((r: TreeRow) => (r.kind === 'call' ? [r.entry.role] : []))
const kinds = (node: TreeNode | undefined) => (node?.rows ?? []).map((r) => r.kind)

describe('a mission reported as a plain session', () => {
  beforeEach(() => vi.mocked(api.get).mockReset())

  it('has the shape PROD served: role session, no mode, crew steps with task keys', async () => {
    const { run } = await load()
    expect(run).toMatchObject({ role: 'session', mode: null, specKeys: ['ALY-267'] })
  })

  it('groups as a launch: nothing lands in Other, one node per task, planning first and final gates last', async () => {
    const { model } = await load()
    const ids = model.nodes.map((n) => n.id)
    expect(ids).not.toContain('other')
    expect(ids[0]).toBe('planning')
    expect(ids[ids.length - 1]).toBe('gates')
    expect(ids).toHaveLength(37)
    expect(model.nodes.find((n) => n.id === 'task:ALY-267.35')?.kind).toBe('docs')
  })

  it('puts the keyless planning crew in Planning and each keyed step under its task', async () => {
    const { model } = await load()
    const node = (id: string) => model.nodes.find((n) => n.id === id)
    expect(roles(node('planning'))).toEqual(['armorer', 'recon', 'strategist'])
    expect(roles(node('task:ALY-267.1'))).toEqual(['pilot', 'copilot', 'medic'])
    expect(roles(node('task:ALY-267.33'))).toEqual(['pilot'])
  })

  it('nests the rounds, the parallel reviews and the task moves inside the task', async () => {
    const { model } = await load()
    const slice = model.nodes.find((n) => n.id === 'task:ALY-267.27')
    expect(kinds(slice)).toEqual(expect.arrayContaining(['call', 'par', 'round', 'task']))
    const round = slice?.rows.find((r) => r.kind === 'round')
    expect(round).toMatchObject({ text: expect.stringContaining('round 2 · after Inspector') })
  })

  it('folds finished nodes and opens the running one, whose run is the one crew out', async () => {
    const { model } = await load()
    expect(model.running).toBe(1)
    expect(model.nodes.filter((n) => n.defaultOpen).map((n) => n.id)).toEqual(['task:ALY-267.33'])
    expect(nodeStatus(model.nodes.find((n) => n.id === 'task:ALY-267.27') as TreeNode, model)).toBe('done')
  })

  it('shows a done task without steps as done, not queued, and it still opens nothing', async () => {
    const { model } = await load()
    const earlier = model.nodes.find((n) => n.id === 'task:ALY-267.24') as TreeNode
    expect(earlier.rows).toEqual([])
    expect(nodeStatus(earlier, model)).toBe('done')
    expect(nodeChips(earlier, model, false).map((c) => c.label)).not.toContain('queued')
    expect(earlier.queued).toBe(true)
  })

  it('keeps the node set of a run the plugin did bind', async () => {
    const { model } = await load({
      snapshot: (s) => {
        s.runs[0].role = 'bridge'
        ;(s.runs[0] as { mode: string | null }).mode = 'mission'
      },
    })
    expect(model.nodes[0].id).toBe('planning')
  })

  it('still has no nodes for a session without crew work', async () => {
    const { model } = await load({ steps: (page) => (page.steps = []), snapshot: (s) => (s.runs[0].subagents = []) })
    expect(model.nodes.filter((n) => n.kind !== 'other')).toEqual([])
  })

  it('keeps crew steps with no spec to go under in Other', async () => {
    const { model } = await load({
      snapshot: (s) => {
        s.runs[0].binding = null
        s.runs[0].specKeys = []
        s.runs[0].subagents = []
      },
      steps: (page) => {
        page.steps = page.steps.slice(0, 2)
        page.events = []
      },
    })
    expect(model.nodes.map((n) => n.id)).toEqual(['other'])
  })
})
