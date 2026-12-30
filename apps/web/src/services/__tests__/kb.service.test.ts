import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockApi = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }
vi.mock('@/services/api', () => ({ default: mockApi }))
const handleRejected = vi.hoisted(() => vi.fn())
vi.mock('@/lib/team-header-rejected', async (orig) => ({
  ...(await orig<typeof import('@/lib/team-header-rejected')>()),
  handleTeamHeaderRejected: handleRejected,
}))

const { kbService, KbApiError } = await import('@/services/kb.service')

const wrap = <T,>(data: T) => ({ data: { statusCode: 200, message: 'ok', data } })
const axiosError = (status: number, code: string, details?: unknown) =>
  Object.assign(new Error('Request failed'), {
    isAxiosError: true,
    response: { status, data: { statusCode: status, error: { message: { code, message: `m-${code}`, details } } } },
  })

beforeEach(() => vi.clearAllMocks())

describe('kbService reads', () => {
  it('spaces returns items', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ items: [{ id: 's1', key: 'ALY' }] }))
    expect(await kbService.spaces()).toEqual([{ id: 's1', key: 'ALY' }])
    expect(mockApi.get).toHaveBeenCalledWith('/api/kb/spaces')
  })

  it('tree encodes the space key and sends parent/depth', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ nodes: [], space_id: null }))
    await kbService.tree('~me', { parent: 'abc', depth: 2 })
    expect(mockApi.get).toHaveBeenCalledWith('/api/kb/spaces/~me/tree?parent=abc&depth=2')
  })

  it('resolvePage sends the path as query', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ id: 'p1', canonical: false }))
    await kbService.resolvePage('/kb/ALY/x-k7Xp3mQ9ab')
    expect(mockApi.get).toHaveBeenCalledWith('/api/kb/pages/resolve?path=%2Fkb%2FALY%2Fx-k7Xp3mQ9ab')
  })

  it('getPage, versions, version, diff, outline, backlinks, specPages, trash', async () => {
    mockApi.get.mockResolvedValue(wrap({}))
    await kbService.getPage('p1')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/pages/p1')
    await kbService.versions('p1', { limit: 10, cursor: 'c' })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/pages/p1/versions?limit=10&cursor=c')
    await kbService.version('p1', 3)
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/pages/p1/versions/3')
    await kbService.diff('p1', 2, 3)
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/pages/p1/diff?from=2&to=3')
    await kbService.outline('p1')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/pages/p1/outline')
    await kbService.backlinks('p1', { limit: 5 })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/pages/p1/backlinks?limit=5')
    await kbService.specPages('spec-uuid')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/specs/spec-uuid/pages')
    await kbService.trash('ALY')
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces/ALY/trash')
  })

  it('search forwards filters and booleans', async () => {
    mockApi.get.mockResolvedValueOnce(wrap({ items: [{ title: 'a' }] }))
    const result = await kbService.search({ q: 'deploy guide', space: 'ALY', include_personal: true, limit: 10 })
    expect(mockApi.get).toHaveBeenCalledWith('/api/kb/search?q=deploy+guide&space=ALY&include_personal=true&limit=10')
    expect(result).toEqual([{ title: 'a' }])
  })
})

describe('kbService writes', () => {
  it('createPage / movePage / deletePage / restorePage / copyPage / capture', async () => {
    mockApi.post.mockResolvedValue(wrap({ id: 'p1' }))
    mockApi.delete.mockResolvedValue(wrap({ id: 'p1', deleted_count: 1, delete_batch_id: 'b' }))
    await kbService.createPage({ space: 'ALY', title: 'T' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages', { space: 'ALY', title: 'T' })
    await kbService.movePage('p1', { parent: null, after: 'p2' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/move', { parent: null, after: 'p2' })
    await kbService.deletePage('p1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/kb/pages/p1')
    await kbService.restorePage('p1')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/restore')
    await kbService.copyPage('p1', { space: '~me' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/copy', { space: '~me' })
    await kbService.capture({ content_md: 'x' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/personal/capture', { content_md: 'x' })
  })

  it('restoreVersion and presence', async () => {
    mockApi.post.mockResolvedValue(wrap({}))
    await kbService.restoreVersion('p1', 2, { base_revision: 5 })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/versions/2/restore', { base_revision: 5 })
    await kbService.presence('p1')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/presence')
  })

  it('attachments: uploadUrl, complete, sign', async () => {
    mockApi.post.mockResolvedValue(wrap({}))
    await kbService.attachmentUploadUrl('p1', { filename: 'a.png', mime_type: 'image/png', size_bytes: 3 })
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/attachments/upload-url', {
      filename: 'a.png',
      mime_type: 'image/png',
      size_bytes: 3,
    })
    await kbService.attachmentComplete('att1')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/attachments/att1/complete')
    await kbService.attachmentSign('p1', ['a', 'b'])
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/kb/pages/p1/attachments/sign', { attachment_ids: ['a', 'b'] })
  })
})

describe('kbService.updatePage', () => {
  const body = { base_revision: 7, content_md: 'x', base_md: 'y' }

  it('saved', async () => {
    mockApi.put.mockResolvedValueOnce(wrap({ id: 'p1', revision: 8, version: 3, updated_at: 't' }))
    const out = await kbService.updatePage('p1', body)
    expect(mockApi.put).toHaveBeenCalledWith('/api/kb/pages/p1', body)
    expect(out.kind).toBe('saved')
  })

  it('merged', async () => {
    mockApi.put.mockResolvedValueOnce(wrap({ id: 'p1', revision: 9, version: 3, updated_at: 't', merged: true }))
    expect((await kbService.updatePage('p1', body)).kind).toBe('merged')
  })

  it('block conflict returns the details instead of throwing', async () => {
    const details = { revision: 8, content_md: 'c', content_sha256: 'h', conflicts: [{ base_index: 1, mine: 'a', theirs: 'b', kind: 'both_changed' }] }
    mockApi.put.mockRejectedValueOnce(axiosError(409, 'KB_BLOCK_CONFLICT', details))
    const out = await kbService.updatePage('p1', body)
    expect(out).toEqual({ kind: 'conflict', conflict: details })
  })

  it('stale revision returns the current content', async () => {
    const details = { revision: 8, content_md: 'c', content_sha256: 'h' }
    mockApi.put.mockRejectedValueOnce(axiosError(409, 'KB_STALE_REVISION', details))
    expect(await kbService.updatePage('p1', body)).toEqual({ kind: 'stale', stale: details })
  })

  it('other errors throw a typed KbApiError', async () => {
    mockApi.put.mockRejectedValueOnce(axiosError(403, 'KB_FORBIDDEN'))
    const err = await kbService.updatePage('p1', body).catch((e) => e)
    expect(err).toBeInstanceOf(KbApiError)
    expect(err).toMatchObject({ code: 'KB_FORBIDDEN', status: 403 })
  })
})

describe('error mapping', () => {
  it('reads error.message.code from the envelope', async () => {
    mockApi.get.mockRejectedValueOnce(axiosError(404, 'KB_NOT_FOUND'))
    const err = await kbService.getPage('p1').catch((e) => e)
    expect(err).toBeInstanceOf(KbApiError)
    expect(err).toMatchObject({ code: 'KB_NOT_FOUND', status: 404 })
  })

  it('unknown shapes map to code null', async () => {
    mockApi.get.mockRejectedValueOnce(new Error('network'))
    const err = await kbService.getPage('p1').catch((e) => e)
    expect(err).toBeInstanceOf(KbApiError)
    expect(err.code).toBeNull()
  })
})

describe('PLAN_LIMIT_REACHED (ALY-239.6)', () => {
  it('keeps the server code string and the details; the closed code stays null', async () => {
    const details = { feature: 'storage_mb', limit: 500, current: 498 }
    mockApi.post.mockRejectedValueOnce(axiosError(403, 'PLAN_LIMIT_REACHED', details))
    const err = await kbService.createPage({} as never).catch((e) => e)
    expect(err).toBeInstanceOf(KbApiError)
    expect(err).toMatchObject({ code: null, status: 403, serverCode: 'PLAN_LIMIT_REACHED', details })
  })

  it('an existing KB code has no extra server code', async () => {
    mockApi.get.mockRejectedValueOnce(axiosError(404, 'KB_NOT_FOUND'))
    const err = await kbService.getPage('p1').catch((e) => e)
    expect(err.code).toBe('KB_NOT_FOUND')
    expect(err.serverCode).toBeUndefined()
  })
})

describe('Retry-After on 429', () => {
  const rateLimited = (headers: Record<string, unknown>, details?: unknown) => {
    const error = axiosError(429, 'KB_RATE_LIMITED', details)
    ;(error as unknown as { response: { headers: unknown } }).response.headers = headers
    return error
  }

  it('exposes the numeric header as details.retry_after (seconds)', async () => {
    mockApi.post.mockRejectedValueOnce(rateLimited({ 'retry-after': '45' }))
    const err = await kbService.presence('p1').catch((e) => e)
    expect(err.status).toBe(429)
    expect(err.details).toMatchObject({ retry_after: 45 })
  })

  it('caps at 600 and keeps existing details', async () => {
    mockApi.post.mockRejectedValueOnce(rateLimited({ 'retry-after': '99999' }, { limit: 5 }))
    const err = await kbService.presence('p1').catch((e) => e)
    expect(err.details).toMatchObject({ retry_after: 600, limit: 5 })
  })

  it('ignores non numeric values and other statuses', async () => {
    mockApi.post.mockRejectedValueOnce(rateLimited({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }))
    const bad = await kbService.presence('p1').catch((e) => e)
    expect(bad.details).toBeUndefined()
    const other = axiosError(503, 'KB_NOT_FOUND')
    ;(other as unknown as { response: { headers: unknown } }).response.headers = { 'retry-after': '30' }
    mockApi.post.mockRejectedValueOnce(other)
    const err = await kbService.presence('p1').catch((e) => e)
    expect(err.details).toBeUndefined()
  })
})

describe('kbService.closeSession (keepalive)', () => {
  it('sends a keepalive fetch with bearer and team header', async () => {
    localStorage.setItem('access_token', 'tok')
    localStorage.setItem('allye_current_team_id', 'team-1')
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    kbService.closeSession('p1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(/\/api\/kb\/pages\/p1\/session\/close$/)
    expect(init.method).toBe('POST')
    expect(init.keepalive).toBe(true)
    expect(init.referrerPolicy).toBe('no-referrer')
    expect(init.headers.Authorization).toBe('Bearer tok')
    expect(init.headers['X-Team-Id']).toBe('team-1')
    vi.unstubAllGlobals()
    localStorage.clear()
  })
})

describe('kbService.updatePageKeepalive (unload flush)', () => {
  it('resolves false when the request fails or the server does not accept it (settled either way)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('net')))
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(false)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 409 })))
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(false)
    vi.unstubAllGlobals()
  })

  it('PUTs the save body with keepalive, bearer and team header', async () => {
    localStorage.setItem('access_token', 'tok')
    localStorage.setItem('allye_current_team_id', 'team-1')
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const sent = await kbService.updatePageKeepalive('p1', { base_revision: 3, base_md: 'a', content_md: 'b' })
    expect(sent).toBe(true)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(/\/api\/kb\/pages\/p1$/)
    expect(init.method).toBe('PUT')
    expect(init.keepalive).toBe(true)
    expect(init.referrerPolicy).toBe('no-referrer')
    expect(init.headers.Authorization).toBe('Bearer tok')
    expect(init.headers['X-Team-Id']).toBe('team-1')
    expect(JSON.parse(init.body)).toEqual({ base_revision: 3, base_md: 'a', content_md: 'b' })
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('skips a body over the keepalive cap (60 KB) without calling fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const sent = await kbService.updatePageKeepalive('p1', { base_revision: 3, content_md: 'x'.repeat(61_000) })
    expect(sent).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('counts bytes, not characters', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    // 25 000 characters of 3 bytes each: 75 000 bytes.
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: '€'.repeat(25_000) })).toBe(false)
    vi.unstubAllGlobals()
  })
})

describe('kbService raw fetches recover from 403 TEAM_HEADER_REJECTED (ALY-222)', () => {
  const rejected = () =>
    new Response(JSON.stringify({ statusCode: 403, code: 'TEAM_HEADER_REJECTED', message: 'x' }), { status: 403 })

  beforeEach(() => {
    localStorage.setItem('access_token', 'tok')
    localStorage.setItem('allye_current_team_id', 'stale')
    handleRejected.mockImplementation(async () => {
      localStorage.setItem('allye_current_team_id', 'fresh')
      return { status: 'switched', teamId: 'fresh', teamName: 'F' }
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('updatePageKeepalive retries once with the new team header and reports the retry result', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(rejected()).mockResolvedValueOnce(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(true)
    expect(handleRejected).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][1].headers['X-Team-Id']).toBe('stale')
    expect(fetchMock.mock.calls[1][1].headers['X-Team-Id']).toBe('fresh')
    expect(fetchMock.mock.calls[1][1].method).toBe('PUT')
  })

  it('updatePageKeepalive does not retry a second time', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => rejected())
    vi.stubGlobal('fetch', fetchMock)
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(handleRejected).toHaveBeenCalledTimes(1)
  })

  it('updatePageKeepalive does not retry other 403s or unparsable bodies', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403 }))
      .mockResolvedValueOnce(new Response('not json', { status: 403 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(false)
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(handleRejected).not.toHaveBeenCalled()
  })

  it('closeSession retries once with the new team header, still fire-and-forget', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(rejected()).mockResolvedValueOnce(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(kbService.closeSession('p1')).toBeUndefined()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(handleRejected).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[1][1].headers['X-Team-Id']).toBe('fresh')
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/\/session\/close$/)
  })

  it('a blocked recovery (circuit breaker) is not retried', async () => {
    handleRejected.mockResolvedValue({ status: 'blocked' })
    const fetchMock = vi.fn().mockImplementation(async () => rejected())
    vi.stubGlobal('fetch', fetchMock)
    expect(await kbService.updatePageKeepalive('p1', { base_revision: 1, content_md: 'x' })).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(handleRejected).toHaveBeenCalledWith('stale')
  })

  it('closeSession does not retry a non-matching 403', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403 }))
    vi.stubGlobal('fetch', fetchMock)
    kbService.closeSession('p1')
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(handleRejected).not.toHaveBeenCalled()
  })
})

describe('kbService.spaces team scope (ALY-156 AC-05)', () => {
  it('sends team_id when given and keeps the exact unscoped URL otherwise', async () => {
    mockApi.get.mockResolvedValue(wrap({ items: [{ id: 's1', key: 'ALY' }] }))
    expect(await kbService.spaces({ team_id: 'team-a' })).toEqual([{ id: 's1', key: 'ALY' }])
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces?team_id=team-a')
    await kbService.spaces({})
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces')
    await kbService.spaces({ team_id: '' })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces')
    await kbService.spaces()
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces')
  })
})

describe('kbService spaceActivity and purgePage (ALY-160)', () => {
  it('spaceActivity encodes the space and sends limit only when given', async () => {
    mockApi.get.mockResolvedValue(wrap({ space_id: 's1', agent_updates_24h: 2, items: [] }))
    expect(await kbService.spaceActivity('~me')).toEqual({ space_id: 's1', agent_updates_24h: 2, items: [] })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces/~me/activity')
    await kbService.spaceActivity('A/B', { limit: 5 })
    expect(mockApi.get).toHaveBeenLastCalledWith('/api/kb/spaces/A%2FB/activity?limit=5')
  })

  it('purgePage posts the batch id to the encoded page', async () => {
    const result = { id: 'p1', delete_batch_id: 'b1', purged_count: 3, remaining: false }
    mockApi.post.mockResolvedValueOnce(wrap(result))
    expect(await kbService.purgePage('p/1', { delete_batch_id: 'b1' })).toEqual(result)
    expect(mockApi.post).toHaveBeenCalledWith('/api/kb/pages/p%2F1/purge', { delete_batch_id: 'b1' })
  })

  it.each([
    [403, 'KB_FORBIDDEN'],
    [404, 'KB_NOT_FOUND'],
    [429, 'KB_LIMIT_EXCEEDED'],
  ])('purgePage maps %i %s to KbApiError', async (status, code) => {
    mockApi.post.mockRejectedValueOnce(axiosError(status, code))
    const err = await kbService.purgePage('p1', { delete_batch_id: 'b1' }).catch((e) => e)
    expect(err).toBeInstanceOf(KbApiError)
    expect(err).toMatchObject({ code, status })
  })

  it('purgePage keeps an uncoded 404 and 429 distinguishable (code null)', async () => {
    for (const status of [404, 429]) {
      mockApi.post.mockRejectedValueOnce(
        Object.assign(new Error('x'), { isAxiosError: true, response: { status, data: { message: 'Not Found' } } }),
      )
      const err = await kbService.purgePage('p1', { delete_batch_id: 'b1' }).catch((e) => e)
      expect(err).toMatchObject({ code: null, status })
    }
  })
})
