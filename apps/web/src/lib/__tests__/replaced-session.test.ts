import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { accountService } from '@/services/account.service'
import api from '@/services/api'

const token = (auth_time: number, session_start?: number) => `h.${btoa(JSON.stringify({ auth_time, session_start }))}.s`
const fetchMock = vi.fn(() => Promise.reject(new Error('offline')))

describe('a password re-check ends the sign-in it replaces (ALY-311)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    localStorage.setItem('refresh_token', token(100))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    fetchMock.mockClear()
    localStorage.clear()
  })

  const reauth = (next: string) => {
    vi.spyOn(api, 'post').mockResolvedValue({ data: { data: { accessToken: 'a', refreshToken: next } } })
    return accountService.passwordReauth('a@b.c', 'secret')
  }

  it('sends the sign-out for the replaced token, after the new one is stored', async () => {
    await reauth(token(200))

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/auth/logout', expect.objectContaining({ body: JSON.stringify({ token: token(100) }) }))
    expect(localStorage.getItem('refresh_token')).toBe(token(200))
  })

  it('sends nothing when both belong to the same sign-in', async () => {
    await reauth(token(100))

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('goes by the start of the sign-in: a later check of the same sign-in sends nothing, the same check time of another does', async () => {
    await reauth(token(200, 100))
    expect(fetchMock).not.toHaveBeenCalled()

    localStorage.setItem('refresh_token', token(200, 50))
    await reauth(token(200))
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})
