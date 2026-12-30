import { useSyncExternalStore } from 'react'

import type { InstallPlatform } from './install'
import { detectPlatform, isStandaloneDisplay, subscribeInstallState } from './install'

/**
 * Platforms where social sign-in fails in the installed app (ALY-272 AC-22, D-12). A fixed
 * constant, empty at release: it changes only through a fix PR once the acceptance spec shows a
 * platform failing, never at runtime, so it is not a rollout flag.
 */
export const SOCIAL_BLOCKED_STANDALONE: readonly InstallPlatform[] = []

export const SOCIAL_BLOCKED_STANDALONE_TEXT =
  "Social sign-in isn't available in the installed app on this device. Use your email and password."

export function isSocialBlocked(list: readonly InstallPlatform[], platform: InstallPlatform, standalone: boolean): boolean {
  return standalone && list.includes(platform)
}

/** Live value for Login; re-reads when the display mode changes (same subscription as the install state). */
export function useSocialSignInBlocked(list: readonly InstallPlatform[] = SOCIAL_BLOCKED_STANDALONE): boolean {
  return useSyncExternalStore(
    subscribeInstallState,
    () => isSocialBlocked(list, detectPlatform(), isStandaloneDisplay()),
    () => false,
  )
}
