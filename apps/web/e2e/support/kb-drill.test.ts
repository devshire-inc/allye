// @vitest-environment node
// Unit tests of the KB drill fixture (ALY-162.1): plan shape, PROD refusal, idempotence, cap cleanup and
// the prefix-checked purge. The API is a fake; no browser or network is involved.
import { describe, expect, it } from 'vitest'
import { E2eGuardError } from './prod-guard.ts'
import { cleanupKbDrill, KB_DRILL_BULK_ROWS, KB_DRILL_LEVELS, planKbDrill, seedKbDrill, type KbDrillContext } from './kb-drill.ts'
import { purgeKbSubtree } from './projects.ts'

const PREFIX = 'e2e-20261019t101010-abc123-'
const ctx = (over: Partial<KbDrillContext> = {}): KbDrillContext => ({
  prefix: PREFIX,
  runId: '20261019t101010-abc123',
  baseUrl: 'https://staging.example/hq/',
  liveUrl: () => 'https://staging.example/hq/kb/~me',
  allowedHosts: undefined,
  ...over,
})

interface Call {
  method: string
  path: string
  body?: unknown
}

interface FakePage {
  id: string
  title: string
  parent_id: string | null
  space_id?: string
  trashed?: string
}

/** In-memory KB: enough of the routes the helpers use. */
function fakeApi(options: { failCreateAt?: number; purgeRoute?: boolean; foreignChild?: boolean; purgeSlices?: number; rootSpace?: string } = {}) {
  const calls: Call[] = []
  const pages = new Map<string, FakePage>()
  let seq = 0
  let slices = options.purgeSlices ?? 1
  const descendants = (id: string): FakePage[] => {
    const out: FakePage[] = []
    for (const page of pages.values()) {
      if (page.parent_id === id) out.push(page, ...descendants(page.id))
    }
    return out
  }
  const api = {
    async call(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, body })
      const url = new URL(path, 'http://x')
      if (method === 'POST' && url.pathname === '/api/kb/pages') {
        const dto = body as { space: string; parent: string | null; title: string }
        if (options.failCreateAt !== undefined && pages.size >= options.failCreateAt) {
          throw new Error('POST /api/kb/pages failed with HTTP 422: KB_LIMIT_EXCEEDED pages_per_space')
        }
        seq += 1
        const id = `p${seq}`
        pages.set(id, { id, title: dto.title, parent_id: dto.parent, space_id: options.rootSpace ?? 'space-me' })
        return { id }
      }
      if (method === 'GET' && url.pathname === '/api/kb/spaces/~me/tree') {
        const parent = url.searchParams.get('parent')
        const nodes = parent === null ? [...pages.values()].filter((p) => p.parent_id === null && !p.trashed) : descendants(parent).filter((p) => !p.trashed)
        return { space_id: 'space-me', nodes }
      }
      if (method === 'GET' && url.pathname === '/api/kb/spaces/~me/trash') {
        return { items: [...pages.values()].filter((p) => p.trashed).map((p) => ({ ...p, delete_batch_id: p.trashed })) }
      }
      const page = /^\/api\/kb\/pages\/([^/]+)(\/purge)?$/.exec(url.pathname)
      if (page) {
        const target = pages.get(page[1])
        if (!target) throw new Error(`${method} ${path} failed with HTTP 404`)
        if (method === 'GET') return target
        if (method === 'DELETE') {
          const batch = `batch-${target.id}`
          for (const p of [target, ...descendants(target.id)]) p.trashed = batch
          return { id: target.id, deleted_count: 1 + descendants(target.id).length, delete_batch_id: batch }
        }
        if (method === 'POST' && page[2]) {
          if (options.purgeRoute === false) throw new Error(`POST ${path} failed with HTTP 404`)
          slices -= 1
          if (slices <= 0) for (const p of [target, ...descendants(target.id)]) pages.delete(p.id)
          return { id: target.id, delete_batch_id: (body as { delete_batch_id: string }).delete_batch_id, purged_count: 10, remaining: slices > 0 }
        }
      }
      throw new Error(`unexpected ${method} ${path}`)
    },
  }
  return { api, calls, pages }
}

describe('planKbDrill', () => {
  const plan = planKbDrill(PREFIX)
  const byKey = new Map(plan.map((page) => [page.key, page]))

  it('puts the run prefix on every title and keeps keys unique', () => {
    expect(plan.every((page) => page.title.startsWith(PREFIX))).toBe(true)
    expect(new Set(plan.map((page) => page.key)).size).toBe(plan.length)
  })

  it('builds the six-level path of the canvas scenario', () => {
    const chain: string[] = []
    for (let key: string | null = 'postmortem'; key !== null; key = byKey.get(key)?.parentKey ?? null) chain.unshift(key)
    expect(chain).toEqual([...KB_DRILL_LEVELS])
    expect(byKey.get('postmortem')?.level).toBe(6)
  })

  it('has a level of at least 150 rows with billing inside it, not first', () => {
    const rows = plan.filter((page) => page.parentKey === 'domains')
    expect(rows.length).toBeGreaterThanOrEqual(KB_DRILL_BULK_ROWS)
    expect(rows.findIndex((page) => page.key === 'billing')).toBeGreaterThan(20)
  })

  it('has long, emoji and right-to-left siblings (QA-016 shape)', () => {
    const titles = plan.filter((page) => page.parentKey === 'billing').map((page) => page.title.slice(PREFIX.length))
    expect(titles.some((title) => title.length > 80)).toBe(true)
    expect(titles.some((title) => /\p{Extended_Pictographic}/u.test(title))).toBe(true)
    expect(titles.some((title) => /[֐-ࣿ]/.test(title))).toBe(true)
  })
})

describe('seedKbDrill', () => {
  it('creates only in ~me, with the prefix on every title, parents before children', async () => {
    const { api, calls, pages } = fakeApi()
    const seed = await seedKbDrill(api, ctx())
    const creates = calls.filter((call) => call.method === 'POST')
    expect(creates.length).toBe(planKbDrill(PREFIX).length)
    expect(creates.every((call) => (call.body as { space: string }).space === '~me')).toBe(true)
    expect([...pages.values()].every((page) => page.title.startsWith(PREFIX))).toBe(true)
    expect(calls.every((call) => !call.path.includes('/spaces/_company') && !call.path.includes('project'))).toBe(true)
    expect(seed.created).toBe(creates.length)
    expect(pages.get(seed.ids.postmortem)?.parent_id).toBe(seed.ids.incident)
  })

  it.each(['https://allye.app/hq/', 'https://api.allye.app/', 'https://app.allye.app/hq/'])('refuses the PROD host %s before any call', async (baseUrl) => {
    const { api, calls } = fakeApi()
    await expect(seedKbDrill(api, ctx({ baseUrl, allowedHosts: 'allye.app,api.allye.app' }))).rejects.toThrow(E2eGuardError)
    expect(calls).toEqual([])
  })

  it('refuses a prefix that is not an e2e run prefix', async () => {
    const { api, calls } = fakeApi()
    await expect(seedKbDrill(api, ctx({ prefix: 'x-' }))).rejects.toThrow(E2eGuardError)
    expect(calls).toEqual([])
  })

  it('is idempotent per run id: a second run creates nothing', async () => {
    const { api, pages } = fakeApi()
    const first = await seedKbDrill(api, ctx())
    const size = pages.size
    const second = await seedKbDrill(api, ctx())
    expect(second.created).toBe(0)
    expect(second.reused).toBe(size)
    expect(pages.size).toBe(size)
    expect(second.rootId).toBe(first.rootId)
  })

  it('stops with a named message and cleans up when a cap blocks the seed', async () => {
    const { api, pages } = fakeApi({ failCreateAt: 40 })
    await expect(seedKbDrill(api, ctx())).rejects.toThrow(/KB_LIMIT_EXCEEDED.*cleaned up \(purged\)/)
    expect(pages.size).toBe(0)
  })
})

describe('purgeKbSubtree', () => {
  it('trashes then purges a fully prefixed subtree, in slices', async () => {
    const { api, calls, pages } = fakeApi({ purgeSlices: 3 })
    const seed = await seedKbDrill(api, ctx())
    const outcome = await cleanupKbDrill(api, seed, ctx())
    expect(outcome.result).toBe('purged')
    expect(calls.filter((call) => call.path.endsWith('/purge')).length).toBe(3)
    expect(pages.size).toBe(0)
  })

  it('refuses, and trashes nothing, when any page below the root lacks the prefix', async () => {
    const { api, calls, pages } = fakeApi()
    const seed = await seedKbDrill(api, ctx())
    pages.set('foreign', { id: 'foreign', title: 'Quarterly plan', parent_id: seed.ids.postmortem })
    await expect(cleanupKbDrill(api, seed, ctx())).rejects.toThrow(E2eGuardError)
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
    expect(calls.some((call) => call.path.endsWith('/purge'))).toBe(false)
  })

  it('refuses to purge when the trash batch holds an unprefixed page', async () => {
    const { api, calls, pages } = fakeApi()
    const seed = await seedKbDrill(api, ctx())
    const original = api.call.bind(api)
    // A page that appears under the subtree between the tree read and the trash.
    api.call = async (method, path, body) => {
      if (method === 'DELETE') pages.set('late', { id: 'late', title: 'Late foreign page', parent_id: seed.ids.postmortem })
      return original(method, path, body)
    }
    await expect(cleanupKbDrill(api, seed, ctx())).rejects.toThrow(E2eGuardError)
    expect(calls.some((call) => call.path.endsWith('/purge'))).toBe(false)
  })

  it('refuses a root that is not in the personal space, trashing nothing', async () => {
    const { api, calls } = fakeApi({ rootSpace: 'space-company' })
    const seed = await seedKbDrill(api, ctx())
    await expect(cleanupKbDrill(api, seed, ctx())).rejects.toThrow(/personal space/)
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
  })

  it('re-applies the PROD guard to the live page origin before each purge call', async () => {
    const { api, calls } = fakeApi({ purgeSlices: 3 })
    const seed = await seedKbDrill(api, ctx())
    let live = 'https://staging.example/hq/kb/~me'
    const outcome = cleanupKbDrill(api, seed, ctx({ liveUrl: () => live }))
    // The page moves to PROD after the first purge slice.
    const original = api.call.bind(api)
    api.call = async (method, path, body) => {
      const result = await original(method, path, body)
      if (path.endsWith('/purge')) live = 'https://allye.app/hq/'
      return result
    }
    await expect(outcome).rejects.toThrow(E2eGuardError)
    expect(calls.filter((call) => call.path.endsWith('/purge')).length).toBe(1)
  })

  it('refuses a live page origin outside the allowlist or on PROD', async () => {
    const { api, calls } = fakeApi()
    await expect(seedKbDrill(api, ctx({ liveUrl: () => 'https://allye.app/hq/' }))).rejects.toThrow(E2eGuardError)
    await expect(seedKbDrill(api, ctx({ liveUrl: () => 'https://elsewhere.example/hq/' }))).rejects.toThrow(E2eGuardError)
    expect(calls).toEqual([])
  })

  it.each(['e2e-a', 'e2e-2026', 'e2e-', 'x-abcd-'])('refuses the weak prefix %s', async (prefix) => {
    const { api, calls } = fakeApi()
    await expect(seedKbDrill(api, ctx({ prefix }))).rejects.toThrow(E2eGuardError)
    expect(calls).toEqual([])
  })

  it('refuses on a PROD host before any call', async () => {
    const { api, calls } = fakeApi()
    await expect(purgeKbSubtree(api, 'p1', ctx({ baseUrl: 'https://allye.app/hq/' }))).rejects.toThrow(E2eGuardError)
    expect(calls).toEqual([])
  })

  it('stops at the trash when the purge route is absent', async () => {
    const { api, pages } = fakeApi({ purgeRoute: false })
    const seed = await seedKbDrill(api, ctx())
    const outcome = await cleanupKbDrill(api, seed, ctx())
    expect(outcome.result).toBe('trashed')
    expect([...pages.values()].every((page) => page.trashed)).toBe(true)
  })
})
