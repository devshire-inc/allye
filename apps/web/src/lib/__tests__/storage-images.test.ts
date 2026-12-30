import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const signAttachments = vi.fn()
vi.mock('@/services/storage.service', () => ({ storageService: { signAttachments: (ids: string[]) => signAttachments(ids) } }))

import {
  getManagedImageResolver,
  isAllowedSignedUrl,
  isManagedImageRef,
  managedImagePath,
  parseManagedImageRef,
  removeManagedImageRefs,
  resetManagedImageResolvers,
} from '@/lib/storage-images'

const HOST = 'https://storage.example.test'
const ID = '0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const signedUrl = (id: string) => `${HOST}/storage/v1/object/sign/uploads/${id}?token=fake`
const item = (id: string, ttlMs = 60_000) => ({ id, url: signedUrl(id), expires_at: new Date(Date.now() + ttlMs).toISOString() })

beforeEach(() => {
  vi.useFakeTimers()
  signAttachments.mockReset()
  signAttachments.mockImplementation(async (ids: string[]) => ({ items: ids.map((id) => item(id)) }))
  resetManagedImageResolvers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('managed image refs (BR-01, BR-03)', () => {
  it('accepts only the exact lowercase path', () => {
    expect(parseManagedImageRef(`/api/storage/${ID}`)).toBe(ID)
    expect(managedImagePath(ID)).toBe(`/api/storage/${ID}`)
    for (const bad of [
      `/api/storage/${ID.toUpperCase()}`,
      `/api/storage/${ID}/../x`,
      `/api/storage/${ID}?x=1`,
      `https://api.example.com/api/storage/${ID}`,
      `/api/storage/${ID}#a`,
      '/api/storage/not-a-uuid',
      '',
      null,
    ]) {
      expect(isManagedImageRef(bad)).toBe(false)
    }
  })

  it('removes the managed path and a legacy URL ending in the storage path (AC-08)', () => {
    const content = `a ![x](/api/storage/${ID}) b ![y](https://h.example.test/storage/v1/object/public/uploads/t/p/f.png) ![z](/api/storage/${uuid(9)})`
    const out = removeManagedImageRefs(content, ID, 't/p/f.png')
    expect(out).toBe(`a  b  ![z](/api/storage/${uuid(9)})`)
  })
})

describe('isAllowedSignedUrl (BR-02, AC-11)', () => {
  it('accepts an https storage object URL on any host (structural check, no host env)', () => {
    expect(isAllowedSignedUrl(signedUrl(ID))).toBe(true)
    expect(isAllowedSignedUrl('https://fake-project.supabase.co/storage/v1/object/sign/uploads/x?token=fake')).toBe(true)
    expect(isAllowedSignedUrl('https://other.example.test/storage/v1/object/public/uploads/x.png')).toBe(true)
  })

  it('rejects non-https, other paths, credentials and non-strings', () => {
    expect(isAllowedSignedUrl(`http://storage.example.test/storage/v1/object/sign/x`)).toBe(false)
    expect(isAllowedSignedUrl('https://storage.example.test/other/x')).toBe(false)
    expect(isAllowedSignedUrl('https://storage.example.test/storage/v1/objects/x')).toBe(false)
    expect(isAllowedSignedUrl('https://user:pw@storage.example.test/storage/v1/object/sign/x')).toBe(false)
    expect(isAllowedSignedUrl('https://user@storage.example.test/storage/v1/object/sign/x')).toBe(false)
    expect(isAllowedSignedUrl('https://evil.example.com/x')).toBe(false)
    expect(isAllowedSignedUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedSignedUrl(undefined)).toBe(false)
  })

  it('treats an id signed with a foreign url as not signed', async () => {
    signAttachments.mockResolvedValue({ items: [{ id: ID, url: 'https://evil.example.com/x', expires_at: new Date(Date.now() + 60_000).toISOString() }] })
    const pending = getManagedImageResolver('t').url(ID)
    const settled = pending.then(() => 'ok', () => 'failed')
    await vi.advanceTimersByTimeAsync(50)
    await expect(settled).resolves.toBe('failed')
  })
})

describe('resolver batching and cache (AC-03)', () => {
  it('signs 51 distinct ids in two calls (50 and 1)', async () => {
    const resolver = getManagedImageResolver('t')
    const ids = Array.from({ length: 51 }, (_, i) => uuid(i + 1))
    const all = Promise.all(ids.map((id) => resolver.url(id)))
    await vi.advanceTimersByTimeAsync(100)
    await all
    expect(signAttachments.mock.calls.map((c) => c[0].length)).toEqual([50, 1])
  })

  it('shares one call for a repeated in-flight id and reuses the cache until 10 s before expiry', async () => {
    const resolver = getManagedImageResolver('t')
    const a = resolver.url(ID)
    const b = resolver.url(ID)
    await vi.advanceTimersByTimeAsync(50)
    await Promise.all([a, b])
    expect(signAttachments).toHaveBeenCalledTimes(1)
    await resolver.url(ID)
    expect(signAttachments).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(49_000) // 60 s ttl, 10 s margin: still cached at 49 s
    await resolver.url(ID)
    expect(signAttachments).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000) // 51 s: inside the margin, sign again
    const again = resolver.url(ID)
    await vi.advanceTimersByTimeAsync(50)
    await again
    expect(signAttachments).toHaveBeenCalledTimes(2)
  })

  it('does not repopulate the cache used after a logout while a call is in flight', async () => {
    let release: (value: unknown) => void = () => undefined
    signAttachments.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
    const before = getManagedImageResolver('t')
    const inFlight = before.url(ID).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(50)
    resetManagedImageResolvers()
    release({ items: [item(ID)] })
    await inFlight
    const after = getManagedImageResolver('t')
    expect(after).not.toBe(before)
    const next = after.url(ID)
    await vi.advanceTimersByTimeAsync(50)
    await next
    expect(signAttachments).toHaveBeenCalledTimes(2)
  })

  it('keeps one resolver per tenant', () => {
    expect(getManagedImageResolver('a')).toBe(getManagedImageResolver('a'))
    expect(getManagedImageResolver('a')).not.toBe(getManagedImageResolver('b'))
  })
})

describe('failures (AC-04)', () => {
  it('splits a 404 batch so the good ids still resolve', async () => {
    const bad = uuid(2)
    signAttachments.mockImplementation(async (ids: string[]) => {
      if (ids.includes(bad)) throw { response: { status: 404 } }
      return { items: ids.map((id) => item(id)) }
    })
    const resolver = getManagedImageResolver('t')
    const good = [uuid(1), uuid(3), uuid(4)]
    const results = Promise.allSettled([...good, bad].map((id) => resolver.url(id)))
    await vi.advanceTimersByTimeAsync(100)
    const settled = await results
    expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected'])
  })

  it.each([429, 500, 503])('does not retry a %s and re-asks only when asked again', async (status) => {
    signAttachments.mockRejectedValueOnce({ response: { status } })
    const resolver = getManagedImageResolver('t')
    const first = resolver.url(ID).then(() => 'ok', () => 'failed')
    await vi.advanceTimersByTimeAsync(50)
    await expect(first).resolves.toBe('failed')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(signAttachments).toHaveBeenCalledTimes(1)
    const retry = resolver.url(ID, { fresh: true })
    await vi.advanceTimersByTimeAsync(50)
    await retry
    expect(signAttachments).toHaveBeenCalledTimes(2)
  })
})
