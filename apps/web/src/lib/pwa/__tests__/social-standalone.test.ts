import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InstallPlatform } from '../install'
import {
  isSocialBlocked,
  SOCIAL_BLOCKED_STANDALONE,
  SOCIAL_BLOCKED_STANDALONE_TEXT,
  useSocialSignInBlocked,
} from '../social-standalone'

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'

function stubEnv(opts: { standalone: boolean; userAgent: string }) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: opts.standalone && query === '(display-mode: standalone)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(opts.userAgent)
}

describe('SOCIAL_BLOCKED_STANDALONE (ALY-272 AC-22, D-12)', () => {
  it('starts empty: nothing changes at release', () => {
    expect(SOCIAL_BLOCKED_STANDALONE).toEqual([])
  })

  it('carries the D-12 text', () => {
    expect(SOCIAL_BLOCKED_STANDALONE_TEXT).toBe(
      "Social sign-in isn't available in the installed app on this device. Use your email and password.",
    )
  })
})

describe('isSocialBlocked', () => {
  const platforms: InstallPlatform[] = ['ios', 'android', 'desktop', 'unknown']

  it('never blocks with an empty list', () => {
    for (const platform of platforms) {
      for (const standalone of [false, true]) expect(isSocialBlocked([], platform, standalone)).toBe(false)
    }
  })

  it('blocks a listed platform that runs standalone', () => {
    expect(isSocialBlocked(['ios'], 'ios', true)).toBe(true)
    expect(isSocialBlocked(['android', 'ios'], 'android', true)).toBe(true)
  })

  it('does not block a listed platform in a browser tab', () => {
    expect(isSocialBlocked(['ios'], 'ios', false)).toBe(false)
  })

  it('does not block an unlisted platform that runs standalone', () => {
    expect(isSocialBlocked(['ios'], 'android', true)).toBe(false)
    expect(isSocialBlocked(['ios'], 'desktop', true)).toBe(false)
  })
})

describe('useSocialSignInBlocked', () => {
  beforeEach(() => {
    stubEnv({ standalone: true, userAgent: ANDROID_UA })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('is false with the shipped (empty) list even when standalone', () => {
    const { result } = renderHook(() => useSocialSignInBlocked())
    expect(result.current).toBe(false)
  })

  it('is true for a listed platform that runs standalone', () => {
    const { result } = renderHook(() => useSocialSignInBlocked(['android']))
    expect(result.current).toBe(true)
  })

  it('is false for a listed platform in a browser tab', () => {
    stubEnv({ standalone: false, userAgent: ANDROID_UA })
    const { result } = renderHook(() => useSocialSignInBlocked(['android']))
    expect(result.current).toBe(false)
  })
})
