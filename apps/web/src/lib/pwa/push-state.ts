// The push state model (ALY-275, D-11). Import-free on purpose: `contexts/auth.context` is in the initial chunk and
// statically imports PUSH_OWNER_KEY, so this file must pull in nothing (no react, no install.ts). It reads no globals;
// the caller samples the browser and passes the sample in.

/** localStorage key of the owner marker: the user id that pressed Enable on this device (D-17). */
export const PUSH_OWNER_KEY = 'allye_push_owner'

export type PushState = 'hidden' | 'needs-install' | 'unsupported' | 'blocked' | 'off' | 'on'

export interface PushEnv {
  /** Electron: no web push, no entry (BR-05). */
  electron: boolean
  /** iOS or iPadOS WebKit. */
  ios: boolean
  /** Running as an installed app (display-mode standalone or fullscreen). */
  standalone: boolean
  hasServiceWorker: boolean
  hasPushManager: boolean
  hasNotification: boolean
  /** The PWA kill constant is set. */
  killed: boolean
  permission: 'default' | 'granted' | 'denied'
  /** The registration holds a push subscription. A missing registration is not an input: it is simply not subscribed. */
  subscribed: boolean
}

/** Precedence: hidden > needs-install > unsupported > blocked > on / off. */
export function computePushState(env: PushEnv): PushState {
  if (env.electron) return 'hidden'
  if (env.ios && !env.standalone) return 'needs-install'
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification || env.killed) return 'unsupported'
  if (env.permission === 'denied') return 'blocked'
  return env.subscribed && env.permission === 'granted' ? 'on' : 'off'
}
