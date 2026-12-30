import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

import {
  handleTeamHeaderRejected,
  isTeamHeaderRejected,
  readApiErrorCode,
  resetTeamHeaderRejectedForTests,
  setRecoverTeamCallback,
} from '../team-header-rejected'

beforeEach(() => {
  vi.clearAllMocks()
  setRecoverTeamCallback(null)
  resetTeamHeaderRejectedForTests()
  localStorage.clear()
  vi.useRealTimers()
})

describe('readApiErrorCode / isTeamHeaderRejected', () => {
  it('reads code from the body top level or from a nested message object, never from message text', () => {
    expect(readApiErrorCode({ code: 'A' })).toBe('A')
    expect(readApiErrorCode({ message: { code: 'B' } })).toBe('B')
    expect(readApiErrorCode({ message: 'TEAM_HEADER_REJECTED' })).toBeUndefined()
    expect(readApiErrorCode(undefined)).toBeUndefined()
  })

  it('matches only 403 with code TEAM_HEADER_REJECTED', () => {
    expect(isTeamHeaderRejected(403, { code: 'TEAM_HEADER_REJECTED' })).toBe(true)
    expect(isTeamHeaderRejected(403, { message: 'TEAM_HEADER_REJECTED' })).toBe(false)
    expect(isTeamHeaderRejected(403, { code: 'SUDO_REQUIRED' })).toBe(false)
    expect(isTeamHeaderRejected(401, { code: 'TEAM_HEADER_REJECTED' })).toBe(false)
  })
})

describe('handleTeamHeaderRejected', () => {
  it('clears the stale id, runs the registered recovery and toasts the new team name', async () => {
    localStorage.setItem('allye_current_team_id', 'stale')
    const recover = vi.fn(async () => {
      expect(localStorage.getItem('allye_current_team_id')).toBeNull()
      return { status: 'switched' as const, teamId: 't2', teamName: 'Platform' }
    })
    setRecoverTeamCallback(recover)

    const result = await handleTeamHeaderRejected()

    expect(result).toEqual({ status: 'switched', teamId: 't2', teamName: 'Platform' })
    expect(recover).toHaveBeenCalledTimes(1)
    expect(toastMock.info).toHaveBeenCalledWith('Your selected team is no longer available. Switched to Platform.')
  })

  it('is single-flight: N parallel calls share one recovery and one toast', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const recover = vi.fn(async () => {
      await gate
      return { status: 'switched' as const, teamId: 't2', teamName: 'Platform' }
    })
    setRecoverTeamCallback(recover)

    const calls = Array.from({ length: 5 }, () => handleTeamHeaderRejected())
    release()
    const results = await Promise.all(calls)

    expect(recover).toHaveBeenCalledTimes(1)
    expect(toastMock.info).toHaveBeenCalledTimes(1)
    results.forEach((r) => expect(r).toEqual({ status: 'switched', teamId: 't2', teamName: 'Platform' }))
  })

  it('runs a new recovery for a later, separate rejection', async () => {
    const recover = vi.fn(async () => ({ status: 'switched' as const, teamId: 't2', teamName: 'P' }))
    setRecoverTeamCallback(recover)
    await handleTeamHeaderRejected()
    await handleTeamHeaderRejected()
    expect(recover).toHaveBeenCalledTimes(2)
  })

  it('zero teams: returns none and toasts the not-a-member message', async () => {
    localStorage.setItem('allye_current_team_id', 'stale')
    setRecoverTeamCallback(async () => ({ status: 'none' }))
    const result = await handleTeamHeaderRejected()
    expect(result).toEqual({ status: 'none' })
    expect(localStorage.getItem('allye_current_team_id')).toBeNull()
    expect(toastMock.info).toHaveBeenCalledWith('You are not a member of any team yet. Ask an admin to add you.')
  })

  it('without a registered callback it still clears the stored id and returns none, silently', async () => {
    localStorage.setItem('allye_current_team_id', 'stale')
    const result = await handleTeamHeaderRejected()
    expect(result).toEqual({ status: 'none' })
    expect(localStorage.getItem('allye_current_team_id')).toBeNull()
    expect(toastMock.info).not.toHaveBeenCalled()
  })

  it('a failing recovery returns none without a toast and without throwing', async () => {
    localStorage.setItem('allye_current_team_id', 'stale')
    setRecoverTeamCallback(async () => { throw new Error('profile down') })
    await expect(handleTeamHeaderRejected()).resolves.toEqual({ status: 'none' })
    expect(localStorage.getItem('allye_current_team_id')).toBeNull()
    expect(toastMock.info).not.toHaveBeenCalled()
  })
})

describe('circuit breaker (ALY-222)', () => {
  const switched = (teamId: string) => async () => ({ status: 'switched' as const, teamId, teamName: teamId })

  it('a rejection of the team just adopted is blocked: no second recovery, no toast', async () => {
    vi.useFakeTimers()
    const recover = vi.fn(switched('t2'))
    setRecoverTeamCallback(recover)
    await handleTeamHeaderRejected('stale')
    toastMock.info.mockClear()

    await expect(handleTeamHeaderRejected('t2')).resolves.toEqual({ status: 'blocked' })
    expect(recover).toHaveBeenCalledTimes(1)
    expect(toastMock.info).not.toHaveBeenCalled()
  })

  it('a rejection of another team still recovers inside the cooldown', async () => {
    vi.useFakeTimers()
    const recover = vi.fn(switched('t2'))
    setRecoverTeamCallback(recover)
    await handleTeamHeaderRejected('stale')
    await handleTeamHeaderRejected('other')
    expect(recover).toHaveBeenCalledTimes(2)
  })

  it('recovers again once the cooldown has passed', async () => {
    vi.useFakeTimers()
    const recover = vi.fn(switched('t2'))
    setRecoverTeamCallback(recover)
    await handleTeamHeaderRejected('stale')
    await vi.advanceTimersByTimeAsync(11_000)
    await expect(handleTeamHeaderRejected('t2')).resolves.toMatchObject({ status: 'switched' })
    expect(recover).toHaveBeenCalledTimes(2)
  })

  it('an aborted recovery (logout in progress) is silent and not remembered', async () => {
    setRecoverTeamCallback(async () => ({ status: 'aborted' }))
    await expect(handleTeamHeaderRejected('stale')).resolves.toEqual({ status: 'aborted' })
    expect(toastMock.info).not.toHaveBeenCalled()
  })
})
