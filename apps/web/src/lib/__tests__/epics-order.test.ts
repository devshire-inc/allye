// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  applyOverviewEpicToggles,
  overviewEpicTogglesFromSearch,
  sortOverviewEpics,
} from '@/lib/projects/epics-order'
import type { OverviewEpic } from '@/types/projects.types'

function epic(key: string, status: OverviewEpic['status'], extra: Partial<OverviewEpic> = {}): OverviewEpic {
  return { id: key, key, title: key, status, progress: { done: 0, total: 0, percent: 0 }, ...extra }
}
const keys = (list: OverviewEpic[]) => list.map((e) => e.key)

describe('sortOverviewEpics', () => {
  it('groups by status in_progress → planned → done → cancelled', () => {
    const out = sortOverviewEpics([epic('C', 'cancelled'), epic('D', 'done'), epic('P', 'planned'), epic('I', 'in_progress')])
    expect(keys(out)).toEqual(['I', 'P', 'D', 'C'])
  })

  it('in_progress: highest progress first, tie → most recently updated', () => {
    const out = sortOverviewEpics([
      epic('low', 'in_progress', { progress: { done: 1, total: 4, percent: 25 }, updated_at: '2026-09-30T00:00:00Z' }),
      epic('highOld', 'in_progress', { progress: { done: 3, total: 4, percent: 75 }, updated_at: '2026-09-01T00:00:00Z' }),
      epic('highNew', 'in_progress', { progress: { done: 6, total: 8, percent: 75 }, updated_at: '2026-09-20T00:00:00Z' }),
      epic('empty', 'in_progress'),
    ])
    expect(keys(out)).toEqual(['highNew', 'highOld', 'low', 'empty'])
  })

  it('planned: position ascending when set, then most recently created', () => {
    const out = sortOverviewEpics([
      epic('newest', 'planned', { created_at: '2026-09-30T00:00:00Z' }),
      epic('pos2', 'planned', { position: 2 }),
      epic('older', 'planned', { created_at: '2026-09-01T00:00:00Z' }),
      epic('pos0', 'planned', { position: 0 }),
    ])
    expect(keys(out)).toEqual(['pos0', 'pos2', 'newest', 'older'])
  })

  it('done: most recently completed (else updated) first; cancelled: most recent first', () => {
    const out = sortOverviewEpics([
      epic('d1', 'done', { updated_at: '2026-09-10T00:00:00Z' }),
      epic('d2', 'done', { completed_at: '2026-09-20T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }),
      epic('c1', 'cancelled', { cancelled_at: '2026-08-01T00:00:00Z' }),
      epic('c2', 'cancelled', { updated_at: '2026-09-01T00:00:00Z' }),
    ])
    expect(keys(out)).toEqual(['d2', 'd1', 'c2', 'c1'])
  })

  it('keeps the API order on full ties (fields missing) and does not mutate the input', () => {
    const input = [epic('A', 'planned'), epic('B', 'planned')]
    expect(keys(sortOverviewEpics(input))).toEqual(['A', 'B'])
    expect(keys(input)).toEqual(['A', 'B'])
  })
})

describe('overview epic toggles ↔ URL', () => {
  it('defaults both off and round-trips, omitting defaults', () => {
    expect(overviewEpicTogglesFromSearch(new URLSearchParams())).toEqual({ showDone: false, showCancelled: false })
    const on = applyOverviewEpicToggles(new URLSearchParams('x=1'), { showDone: true, showCancelled: true })
    expect(on.toString()).toBe('x=1&epics_done=1&epics_cancelled=1')
    expect(overviewEpicTogglesFromSearch(on)).toEqual({ showDone: true, showCancelled: true })
    expect(applyOverviewEpicToggles(on, { showDone: false, showCancelled: false }).toString()).toBe('x=1')
  })
})
