import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearPendingInvite,
  holdJoinPass,
  inviteLinkTokenFor,
  joinPassFor,
  readPendingInvite,
  savePendingInvite,
} from '../../lib/pending-invite-store'

const MINUTE = 60 * 1000

describe('pending invite store (ALY-332 D-15)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    sessionStorage.clear()
    localStorage.clear()
    clearPendingInvite()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps the link token in this tab for at most 30 minutes', () => {
    expect(savePendingInvite('lt')).toBe(true)
    vi.advanceTimersByTime(30 * MINUTE)
    expect(readPendingInvite()).toBe('lt')
    vi.advanceTimersByTime(1)
    expect(readPendingInvite()).toBeNull()
    expect(sessionStorage.length).toBe(0)
  })

  it('does not start the 30 minutes again when the same token is saved again', () => {
    savePendingInvite('lt')
    vi.advanceTimersByTime(20 * MINUTE)
    expect(savePendingInvite('lt')).toBe(true)
    vi.advanceTimersByTime(10 * MINUTE + 1)
    expect(readPendingInvite()).toBeNull()
  })

  it('gives the link token only for the accept page as return path', () => {
    savePendingInvite('lt')
    expect(inviteLinkTokenFor('/accept-invite')).toBe('lt')
    for (const path of ['/', '/projects', '/accept-invites', '/x/accept-invite']) expect(inviteLinkTokenFor(path)).toBeNull()
  })

  it('keeps the pass in memory only, for its own link, and drops it with the token', () => {
    savePendingInvite('lt')
    holdJoinPass('lt', 'the-pass')
    expect(joinPassFor('lt')).toBe('the-pass')
    expect(joinPassFor('other')).toBeNull()
    expect(JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)])).not.toContain('the-pass')
    clearPendingInvite()
    expect(joinPassFor('lt')).toBeNull()
    expect(readPendingInvite()).toBeNull()
  })

  it('drops the pass when the token expires or another link takes its place', () => {
    savePendingInvite('lt')
    holdJoinPass('lt', 'the-pass')
    savePendingInvite('lt-2')
    expect(joinPassFor('lt')).toBeNull()
    holdJoinPass('lt-2', 'pass-2')
    vi.advanceTimersByTime(31 * MINUTE)
    expect(readPendingInvite()).toBeNull()
    expect(joinPassFor('lt-2')).toBeNull()
  })

  it('removes a malformed entry and survives a storage that refuses', () => {
    savePendingInvite('lt')
    const key = sessionStorage.key(0) as string
    for (const raw of ['{', 'null', '{"linkToken":1}', '{"linkToken":"lt"}']) {
      sessionStorage.setItem(key, raw)
      expect(readPendingInvite()).toBeNull()
      expect(sessionStorage.getItem(key)).toBeNull()
    }
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(savePendingInvite('lt')).toBe(false)
  })
})
