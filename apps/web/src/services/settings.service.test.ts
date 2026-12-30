import { beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import { settingsService } from '@/services/settings.service'

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), patch: vi.fn() } }))

const get = vi.mocked(api.get)
const patch = vi.mocked(api.patch)

beforeEach(() => vi.clearAllMocks())

// ALY-259.1 (ALY-257 D-04): GET/PATCH /api/user-settings carry `{theme, detailedLive}`.
describe('settingsService', () => {
  it('get reads theme and detailedLive from the envelope', async () => {
    get.mockResolvedValueOnce({ data: { data: { theme: 'allye', detailedLive: false } } } as never)
    await expect(settingsService.get()).resolves.toEqual({ theme: 'allye', detailedLive: false })
    expect(get).toHaveBeenCalledWith('/api/user-settings')
  })

  it('get accepts a bare body', async () => {
    get.mockResolvedValueOnce({ data: { theme: 'dark', detailedLive: true } } as never)
    await expect(settingsService.get()).resolves.toEqual({ theme: 'dark', detailedLive: true })
  })

  it('get drops a non-boolean detailedLive, a non-string theme and unknown keys', async () => {
    get.mockResolvedValueOnce({ data: { data: { theme: 3, detailedLive: 'false', extra: 1 } } } as never)
    await expect(settingsService.get()).resolves.toEqual({})
  })

  it('get returns an empty object for an empty or non-object body', async () => {
    get.mockResolvedValueOnce({ data: null } as never)
    await expect(settingsService.get()).resolves.toEqual({})
    get.mockResolvedValueOnce({ data: 'oops' } as never)
    await expect(settingsService.get()).resolves.toEqual({})
  })

  it('update PATCHes exactly the body it is given and returns the saved settings', async () => {
    patch.mockResolvedValueOnce({ data: { data: { theme: 'allye', detailedLive: false } } } as never)
    await expect(settingsService.update({ detailedLive: false })).resolves.toEqual({ theme: 'allye', detailedLive: false })
    expect(patch).toHaveBeenCalledWith('/api/user-settings', { detailedLive: false })
  })

  it('update with a theme only never sends detailedLive', async () => {
    patch.mockResolvedValueOnce({ data: { data: { theme: 'dracula' } } } as never)
    await expect(settingsService.update({ theme: 'dracula' })).resolves.toEqual({ theme: 'dracula' })
    expect(patch).toHaveBeenCalledWith('/api/user-settings', { theme: 'dracula' })
  })

  it('lets transport errors through unchanged', async () => {
    const err = new Error('boom')
    patch.mockRejectedValueOnce(err)
    await expect(settingsService.update({ detailedLive: true })).rejects.toBe(err)
  })
})
