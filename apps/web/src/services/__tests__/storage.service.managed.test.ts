// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const post = vi.fn()
vi.mock('@/services/api', () => ({ default: { post: (...args: unknown[]) => post(...args), get: vi.fn(), delete: vi.fn() } }))

import { storageService } from '@/services/storage.service'

const ID = '0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10'

beforeEach(() => {
  post.mockReset()
})

afterEach(() => vi.unstubAllGlobals())

describe('storageService (ALY-220)', () => {
  it('signAttachments posts the ids and unwraps the items', async () => {
    const items = [{ id: ID, url: 'https://storage.example.test/s', expires_at: '2030-01-01T00:00:00Z' }]
    post.mockResolvedValue({ data: { data: { data: { items } } } })
    await expect(storageService.signAttachments([ID])).resolves.toEqual({ items })
    expect(post).toHaveBeenCalledWith('/api/storage/sign', { ids: [ID] })
  })

  it('uploadImage returns the relative managed path the API answers as the attachment url (AC-01, BR-01)', async () => {
    post
      .mockResolvedValueOnce({ data: { data: { data: { signedUrl: 'https://s.example/upload', token: 't', path: 'tn/tk/a.png' } } } })
      .mockResolvedValueOnce({
        data: { data: { data: { id: ID, filename: 'a.png', url: `/api/storage/${ID}` } } },
      })
    vi.spyOn(storageService, 'getImageDimensions').mockResolvedValue({ width: 1, height: 1 })
    const file = new File([new Uint8Array(10)], 'a.png', { type: 'image/png' })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    const result = await storageService.uploadImage(file, 'comment', 'c1')
    expect(fetchMock).toHaveBeenCalledWith('https://s.example/upload', expect.objectContaining({ method: 'PUT' }))
    expect(result.url).toBe(`/api/storage/${ID}`)
  })
})
