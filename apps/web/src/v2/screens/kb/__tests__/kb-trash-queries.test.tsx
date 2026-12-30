import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { KbApiError, kbService } from '@/services/kb.service'
import { queryKeys } from '@/lib/query-keys'
import type { KbPurgeResult } from '@/types/kb.types'
import { useKbBulkTrash, usePurgeKbTrashed } from '../kb-trash-queries'
import type { KbPurgeOutcome } from '../kb-trash-queries'
import { kbCodedError, kbWrapper, makeKbTree, makeKbTreeNode, makeQueryClient } from './harness'

// ALY-160.9 (BR-08, AC-14, AC-15, AC-16, D-07): the capped purge loop of "Delete forever".

vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { purgePage: vi.fn(), deletePage: vi.fn(), restorePage: vi.fn() } }
})

const purge = vi.mocked(kbService.purgePage)

const slice = (purged_count: number, remaining: boolean, batch = 'b1'): KbPurgeResult => ({
  id: 'p1',
  delete_batch_id: batch,
  purged_count,
  remaining,
})

function setup() {
  const client = makeQueryClient()
  const seed = (key: readonly unknown[]) => client.setQueryData(key, { seeded: true })
  seed(queryKeys.kb.trash('ALY'))
  seed(queryKeys.kb.tree('ALY'))
  seed(queryKeys.kb.resolved('/kb/ALY/x'))
  seed(queryKeys.kb.trash('OTHER'))
  seed(queryKeys.kb.tree('OTHER'))
  const view = renderHook(() => usePurgeKbTrashed('ALY'), { wrapper: kbWrapper('/kb', client) })
  const run = (page = 'k7Xp3mQ9ab', batchId = 'b1'): Promise<KbPurgeOutcome> =>
    act(() => view.result.current.mutateAsync({ page, batchId })) as Promise<KbPurgeOutcome>
  const stale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated === true
  return { client, run, stale }
}

beforeEach(() => purge.mockReset())

describe('usePurgeKbTrashed loop', () => {
  it('a single call with remaining false is done', async () => {
    purge.mockResolvedValueOnce(slice(4, false))
    const { run } = setup()
    expect(await run()).toEqual({ status: 'done', purged: 4 })
    expect(purge).toHaveBeenCalledTimes(1)
    expect(purge).toHaveBeenCalledWith('k7Xp3mQ9ab', { delete_batch_id: 'b1' })
  })

  it('repeats while remaining is true and sums the slices', async () => {
    purge.mockResolvedValueOnce(slice(2, true)).mockResolvedValueOnce(slice(2, true)).mockResolvedValueOnce(slice(1, false))
    const { run } = setup()
    expect(await run()).toEqual({ status: 'done', purged: 5 })
    expect(purge).toHaveBeenCalledTimes(3)
  })

  it('stops at 50 calls with remaining still true: partial', async () => {
    purge.mockResolvedValue(slice(1, true))
    const { run } = setup()
    expect(await run()).toEqual({ status: 'partial', purged: 50 })
    expect(purge).toHaveBeenCalledTimes(50)
  })

  it('stops at purged_count 0 with remaining true: partial', async () => {
    purge.mockResolvedValueOnce(slice(3, true)).mockResolvedValueOnce(slice(0, true))
    const { run } = setup()
    expect(await run()).toEqual({ status: 'partial', purged: 3 })
    expect(purge).toHaveBeenCalledTimes(2)
  })
})

describe('usePurgeKbTrashed errors', () => {
  it('429 on the first call is an error, row stays, nothing invalidated', async () => {
    const err = kbCodedError('slow down', 429, 'KB_LIMIT_EXCEEDED')
    purge.mockRejectedValueOnce(err)
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'error', purged: 0, error: err })
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(false)
    expect(stale(queryKeys.kb.tree('ALY'))).toBe(false)
  })

  it('an uncoded 429 on a later call is an error with the partial count, and refreshes', async () => {
    const err = kbCodedError('throttled', 429)
    purge.mockResolvedValueOnce(slice(2, true)).mockRejectedValueOnce(err)
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'error', purged: 2, error: err })
    expect(purge).toHaveBeenCalledTimes(2)
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(true)
  })

  it('403 is an error', async () => {
    const err = kbCodedError('no', 403, 'KB_FORBIDDEN')
    purge.mockRejectedValueOnce(err)
    const { run } = setup()
    expect(await run()).toEqual({ status: 'error', purged: 0, error: err })
  })

  it('500 is an error', async () => {
    const err = kbCodedError('boom', 500)
    purge.mockRejectedValueOnce(err)
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'error', purged: 0, error: err })
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(false)
  })

  it('a non-API error is an error', async () => {
    const err = new Error('network')
    purge.mockRejectedValueOnce(err)
    const { run } = setup()
    expect(await run()).toEqual({ status: 'error', purged: 0, error: err })
  })

  it('coded KB_NOT_FOUND on the first call is gone: no throw, trash and tree refreshed', async () => {
    purge.mockRejectedValueOnce(kbCodedError('Not found', 404, 'KB_NOT_FOUND'))
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'gone', purged: 0 })
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(true)
    expect(stale(queryKeys.kb.tree('ALY'))).toBe(true)
  })

  it('coded KB_NOT_FOUND after a slice is partial', async () => {
    purge.mockResolvedValueOnce(slice(2, true)).mockRejectedValueOnce(kbCodedError('Not found', 404, 'KB_NOT_FOUND'))
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'partial', purged: 2 })
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(true)
  })

  it('uncoded 404 on the first call is unavailable and invalidates nothing', async () => {
    purge.mockRejectedValueOnce(kbCodedError('Cannot POST', 404))
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'unavailable', purged: 0 })
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(false)
  })

  it('uncoded 404 after a slice is partial and refreshes', async () => {
    purge.mockResolvedValueOnce(slice(1, true)).mockRejectedValueOnce(kbCodedError('Cannot POST', 404))
    const { run, stale } = setup()
    expect(await run()).toEqual({ status: 'partial', purged: 1 })
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(true)
  })
})

describe('usePurgeKbTrashed cache and calls', () => {
  it('invalidates only this space (trash, tree, resolved paths)', async () => {
    purge.mockResolvedValueOnce(slice(1, false))
    const { run, stale } = setup()
    await run()
    expect(stale(queryKeys.kb.trash('ALY'))).toBe(true)
    expect(stale(queryKeys.kb.tree('ALY'))).toBe(true)
    expect(stale(queryKeys.kb.resolved('/kb/ALY/x'))).toBe(true)
    expect(stale(queryKeys.kb.trash('OTHER'))).toBe(false)
    expect(stale(queryKeys.kb.tree('OTHER'))).toBe(false)
  })

  it('takes the batch id per call: after a refresh the new id is used, never the old one', async () => {
    purge
      .mockRejectedValueOnce(kbCodedError('Not found', 404, 'KB_NOT_FOUND'))
      .mockResolvedValueOnce(slice(2, false, 'b2'))
    const { run } = setup()
    expect((await run('k7Xp3mQ9ab', 'b1')).status).toBe('gone')
    expect((await run('k7Xp3mQ9ab', 'b2')).status).toBe('done')
    expect(purge.mock.calls.map((c) => c[1])).toEqual([{ delete_batch_id: 'b1' }, { delete_batch_id: 'b2' }])
  })

  it('a second purge of the same batch while one runs does not call the API', async () => {
    let release: (r: KbPurgeResult) => void = () => {}
    purge.mockReturnValueOnce(new Promise<KbPurgeResult>((res) => (release = res)))
    const { client } = setup()
    const view = renderHook(() => usePurgeKbTrashed('ALY'), { wrapper: kbWrapper('/kb', client) })
    let first: Promise<KbPurgeOutcome> = Promise.resolve({ status: 'done', purged: 0 })
    let second: KbPurgeOutcome | undefined
    act(() => {
      first = view.result.current.mutateAsync({ page: 'k7Xp3mQ9ab', batchId: 'b1' })
    })
    await act(async () => {
      second = await view.result.current.mutateAsync({ page: 'k7Xp3mQ9ab', batchId: 'b1' })
    })
    expect(second).toEqual({ status: 'busy', purged: 0 })
    expect(purge).toHaveBeenCalledTimes(1)
    await act(async () => {
      release(slice(1, false))
      await first
    })
    expect(await first).toEqual({ status: 'done', purged: 1 })
  })

  it('the guard releases after the run, so the same batch can be purged again', async () => {
    purge.mockResolvedValueOnce(slice(0, true)).mockResolvedValueOnce(slice(1, false))
    const { run } = setup()
    expect((await run()).status).toBe('partial')
    expect((await run()).status).toBe('done')
  })
})


// ALY-161.5 (BR-05, AC-08, AC-09, D-04): bulk Trash and its one Undo.
describe('useKbBulkTrash', () => {
  const del = vi.mocked(kbService.deletePage)
  const restore = vi.mocked(kbService.restorePage)
  const deleted = (id: string) => ({ id, deleted_count: 1, delete_batch_id: `batch-${id}` })

  function bulkSetup() {
    const client = makeQueryClient()
    client.setQueryData(queryKeys.kb.tree('ALY'), makeKbTree(['a', 'b', 'c', 'd'].map((id, i) => makeKbTreeNode(id, { position: `a${i}` }))))
    const spy = vi.spyOn(client, 'invalidateQueries')
    const view = renderHook(() => useKbBulkTrash('ALY'), { wrapper: kbWrapper('/kb', client) })
    const count = (key: readonly unknown[]) =>
      spy.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(key)).length
    return { view, count, client }
  }

  beforeEach(() => {
    del.mockReset().mockImplementation(async (id: string) => deleted(id))
    restore.mockReset().mockResolvedValue({ id: 'x' } as never)
  })

  it('trashes one by one in the given order, returns the trashed page ids, refreshes the trash once and refetches no tree (ALY-253 AC-16)', async () => {
    const { view, count } = bulkSetup()
    const run = await act(() => view.result.current.trash(['a', 'b', 'c']))
    expect(del.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c'])
    expect(run.trashed).toEqual(['a', 'b', 'c'])
    expect(run.result.failed).toEqual([])
    expect(count(queryKeys.kb.tree('ALY'))).toBe(0)
    expect(count(queryKeys.kb.trash('ALY'))).toBe(1)
  })

  it('a failed page fails only itself; the others go on', async () => {
    del.mockImplementation(async (id: string) => {
      if (id === 'b') throw kbCodedError('No', 403, 'KB_FORBIDDEN')
      return deleted(id)
    })
    const { view } = bulkSetup()
    const run = await act(() => view.result.current.trash(['a', 'b', 'c']))
    expect(run.trashed).toEqual(['a', 'c'])
    expect(run.result.failed.map((f) => f.id)).toEqual(['b'])
  })

  it('stops on a 429, counts the pages not tried, and still refetches once', async () => {
    del.mockResolvedValueOnce(deleted('a')).mockRejectedValueOnce(kbCodedError('Slow', 429, 'KB_LIMIT_EXCEEDED'))
    const { view, count } = bulkSetup()
    const run = await act(() => view.result.current.trash(['a', 'b', 'c']))
    expect(del).toHaveBeenCalledTimes(2)
    expect(run.result.stoppedByRateLimit).toBe(true)
    expect(run.result.notRun).toEqual(['c'])
    expect(count(queryKeys.kb.tree('ALY'))).toBe(1)
  })

  it('undo restores every trashed page by page id in REVERSE order and refetches once', async () => {
    const { view, count } = bulkSetup()
    const undone = await act(() => view.result.current.undo(['a', 'b', 'c']))
    expect(restore.mock.calls.map((c) => c[0])).toEqual(['c', 'b', 'a'])
    expect(undone).toMatchObject({ restored: 3, failed: 0, error: null })
    expect(count(queryKeys.kb.tree('ALY'))).toBe(1)
    expect(count(queryKeys.kb.trash('ALY'))).toBe(1)
  })

  // ALY-343 (R-08): the plan refusal is the error worth explaining, wherever it comes in the run.
  it('undo returns the plan refusal even when another failure came first', async () => {
    const refusal = new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status: 403, message: 'x' })
    restore.mockRejectedValueOnce(kbCodedError('gone', 404, 'KB_NOT_FOUND')).mockRejectedValueOnce(refusal)
    const { view } = bulkSetup()
    const undone = await act(() => view.result.current.undo(['a', 'b']))
    expect(undone).toMatchObject({ restored: 0, failed: 2 })
    expect(undone.error).toBe(refusal)
  })

  it('undo tolerates KB_NOT_FOUND (already restored or purged): the rest are still restored and one summary comes back', async () => {
    restore.mockImplementation(async (id: string) => {
      if (id === 'b') throw kbCodedError('Gone', 404, 'KB_NOT_FOUND')
      return { id } as never
    })
    const { view } = bulkSetup()
    const undone = await act(() => view.result.current.undo(['a', 'b', 'c']))
    expect(restore.mock.calls.map((c) => c[0])).toEqual(['c', 'b', 'a'])
    expect(undone.restored).toBe(2)
    expect(undone.failed).toBe(1)
    expect(undone.error).toMatchObject({ code: 'KB_NOT_FOUND' })
  })

  it('undo stops on a 429 and counts the pages not tried as not restored', async () => {
    restore.mockResolvedValueOnce({ id: 'c' } as never).mockRejectedValueOnce(kbCodedError('Slow', 429, 'KB_LIMIT_EXCEEDED'))
    const { view } = bulkSetup()
    const undone = await act(() => view.result.current.undo(['a', 'b', 'c']))
    expect(restore).toHaveBeenCalledTimes(2)
    expect(undone).toMatchObject({ restored: 1, failed: 2, rateLimited: true })
  })
})
