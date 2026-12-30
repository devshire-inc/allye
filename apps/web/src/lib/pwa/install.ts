import { useSyncExternalStore } from 'react'

import { isElectron } from '@/lib/desktop'

import {
  getCapturedPrompt,
  isAppInstalled,
  subscribeCapture,
  takeCapturedPrompt,
} from './install-capture'

/**
 * Install state (ALY-272 AC-15, AC-19). Precedence: `hidden` (Electron) > `installed` > `prompt` >
 * `ios` > `manual`. The capture of `beforeinstallprompt` itself is `install-capture.ts`, the only
 * eager code; this module is lazy. `promptInstall` is never called by an effect: only a user press
 * may call it (BR-03).
 */
export type InstallState = 'installed' | 'prompt' | 'ios' | 'manual' | 'hidden'

/**
 * - `ios`: iPhone, iPod, iPad, or iPadOS reporting a Macintosh user agent (touch points above 1)
 * - `android`: Android user agent
 * - `desktop`: any other browser with a user agent (desktop Safari included)
 * - `unknown`: no user agent (no window, tests)
 */
export type InstallPlatform = 'ios' | 'android' | 'desktop' | 'unknown'

export interface InstallEnv {
  isElectron: boolean
  displayModeStandalone: boolean
  navigatorStandalone: boolean
  /** From the `appinstalled` event. */
  appInstalled: boolean
  hasPromptEvent: boolean
  userAgent: string
  maxTouchPoints: number
}

export interface PlatformEnv {
  userAgent: string
  maxTouchPoints: number
}

export type InstallOutcome = 'accepted' | 'dismissed' | 'unavailable'

function readPlatformEnv(): PlatformEnv {
  if (typeof navigator === 'undefined') return { userAgent: '', maxTouchPoints: 0 }
  return { userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints ?? 0 }
}

export function detectPlatform(env: PlatformEnv = readPlatformEnv()): InstallPlatform {
  const { userAgent, maxTouchPoints } = env
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'ios'
  // iPadOS 13+ reports a Macintosh UA: only its touch screen tells it from desktop Safari.
  if (userAgent.includes('Macintosh') && maxTouchPoints > 1) return 'ios'
  if (userAgent.includes('Android')) return 'android'
  return userAgent ? 'desktop' : 'unknown'
}

export function computeInstallState(env: InstallEnv): InstallState {
  if (env.isElectron) return 'hidden'
  if (env.displayModeStandalone || env.navigatorStandalone || env.appInstalled) return 'installed'
  if (env.hasPromptEvent) return 'prompt'
  if (detectPlatform(env) === 'ios') return 'ios'
  return 'manual'
}

const STANDALONE_QUERY = '(display-mode: standalone)'

function standaloneQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(STANDALONE_QUERY) : null
}

function readEnv(): InstallEnv {
  return {
    isElectron: isElectron(),
    displayModeStandalone: standaloneQuery()?.matches === true,
    navigatorStandalone: (navigator as Navigator & { standalone?: boolean }).standalone === true,
    appInstalled: isAppInstalled(),
    hasPromptEvent: getCapturedPrompt() !== null,
    ...readPlatformEnv(),
  }
}

/** True when the page runs in an installed window (display-mode standalone or iOS `navigator.standalone`). */
export function isStandaloneDisplay(): boolean {
  if (typeof window === 'undefined') return false
  return (
    standaloneQuery()?.matches === true || (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

export function getInstallState(): InstallState {
  if (typeof window === 'undefined') return 'hidden'
  return computeInstallState(readEnv())
}

export function subscribeInstallState(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const unsubscribeCapture = subscribeCapture(listener)
  const query = standaloneQuery()
  query?.addEventListener?.('change', listener)
  return () => {
    unsubscribeCapture()
    query?.removeEventListener?.('change', listener)
  }
}

export function useInstallState(): InstallState {
  return useSyncExternalStore(subscribeInstallState, getInstallState, () => 'hidden')
}

/**
 * Shows the browser install dialog. Only a user press may call this (BR-03). `prompt()` runs at
 * most once per captured event: the event is cleared before `userChoice` is awaited, so a double
 * press returns `unavailable`. After a dismissal the state is `manual` until the browser fires
 * `beforeinstallprompt` again.
 */
export async function promptInstall(): Promise<InstallOutcome> {
  const event = takeCapturedPrompt()
  if (!event) return 'unavailable'
  try {
    await event.prompt()
    const choice = await event.userChoice
    return choice.outcome
  } catch {
    return 'unavailable'
  }
}
