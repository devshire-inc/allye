import { isElectron } from '@/lib/desktop'
import { readApiErrorCode } from '@/lib/team-header-rejected'
import { liveService } from '@/services/live.service'
import { Logger } from '@/services/logger.service'
import type { PushSubscriptionBody } from '@/types/live.types'

import { detectPlatform, isStandaloneDisplay } from './install'
import { PUSH_OWNER_KEY, type PushEnv } from './push-state'
import { SW_SCOPE } from './sw-protocol'

// The web push client (ALY-275 D-09): enable and disable for the Live header entry. Lazy on purpose (the hook loads it
// in an effect, never from the initial chunk) and free of any UI import: failures are thrown, and the screen shows them.
// It also holds the sync on open (AC-13, AC-14) and the logout cleanup (AC-15), called from the shell and the auth context.

/** How long Enable waits for a worker that is still installing for the first time (`ready` never settles without one). */
const WORKER_WAIT_MS = 5000

export type PushErrorReason = 'worker-timeout' | 'bad-key' | 'subscribe-failed' | 'bad-subscription'

const PUSH_ERROR_COPY: Record<PushErrorReason, string> = {
  'worker-timeout': 'Notifications cannot start yet because Allye is still installing. Try again in a moment.',
  'bad-key': 'Allye received an invalid notification key from the server. Try again later.',
  'subscribe-failed': 'This browser could not subscribe to notifications. Check your browser settings and try again.',
  'bad-subscription': 'This browser returned an incomplete notification subscription. Try again.',
}

/** A failure of this module itself. The message is fixed copy written here, never text from the network. */
export class PushError extends Error {
  readonly reason: PushErrorReason

  constructor(reason: PushErrorReason) {
    super(PUSH_ERROR_COPY[reason])
    this.name = 'PushError'
    this.reason = reason
  }
}

/** Logs the client's own failures by reason only: never the endpoint, the keys or the cause. */
function logPushError(operation: string, error: unknown): void {
  if (error instanceof PushError) Logger.warn(`[push] ${operation} failed`, { reason: error.reason })
}

export type EnableOutcome =
  | { kind: 'on' }
  | { kind: 'blocked' }
  /** The prompt was dismissed: still `default`, nothing to report. */
  | { kind: 'off' }
  /** A newer worker is on its way (D-16): reload first. Nothing was asked or subscribed. */
  | { kind: 'reload-needed' }
  /** Another change is running. */
  | { kind: 'busy' }

export type DisableOutcome = { kind: 'off' } | { kind: 'busy' }

interface PushCache {
  /** The registration of the app scope, resolved on mount with `getRegistration` (never `register`). */
  registration: ServiceWorkerRegistration | null
  /** Whether that registration held a push subscription when last read. */
  subscribed: boolean
}

/** Held so the click can read `waiting` and `installing` with nothing awaited before the permission prompt (AC-03). */
export const pushRegistrationCache: PushCache = { registration: null, subscribed: false }

let busy = false

/** Test seam: forgets the held registration and releases the lock. */
export function resetPushClientForTests(): void {
  pushRegistrationCache.registration = null
  pushRegistrationCache.subscribed = false
  busy = false
}

/**
 * Resolves the held registration and whether it is subscribed. Reads only; it never asks for a permission, never
 * registers a worker and never waits on `ready` (BR-01). Electron has no web push: nothing is read.
 */
export async function loadPushRegistration(): Promise<void> {
  pushRegistrationCache.registration = null
  pushRegistrationCache.subscribed = false
  if (isElectron() || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  try {
    const registration = (await navigator.serviceWorker.getRegistration(SW_SCOPE)) ?? null
    pushRegistrationCache.registration = registration
    const subscription = registration && 'pushManager' in registration ? await registration.pushManager.getSubscription() : null
    pushRegistrationCache.subscribed = subscription !== null
  } catch {
    pushRegistrationCache.registration = null
    pushRegistrationCache.subscribed = false
  }
}

/** The sample `computePushState` needs. */
export function readPushEnv(): PushEnv {
  const hasNotification = typeof Notification !== 'undefined'
  return {
    electron: isElectron(),
    ios: detectPlatform() === 'ios',
    standalone: isStandaloneDisplay(),
    hasServiceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    hasPushManager: typeof window !== 'undefined' && 'PushManager' in window,
    hasNotification,
    killed: import.meta.env.VITE_PWA_KILL === '1',
    permission: hasNotification ? Notification.permission : 'default',
    subscribed: pushRegistrationCache.subscribed,
  }
}

const BASE64URL = /^[A-Za-z0-9_-]{1,256}$/

/** The API key (base64url) as the bytes `subscribe` wants; anything else is refused before the browser sees it. */
function decodeVapidKey(key: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL.test(key)) throw new PushError('bad-key')
  try {
    const binary = atob(key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(key.length / 4) * 4, '='))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    throw new PushError('bad-key')
  }
}

/** The request body of a subscription. `toJSON().keys` is optional in the platform type, so each part is checked. */
function toBody(subscription: PushSubscription): PushSubscriptionBody {
  const json = subscription.toJSON()
  const endpoint = json.endpoint
  const p256dh = json.keys?.p256dh
  const auth = json.keys?.auth
  if (!endpoint || !p256dh || !auth) throw new PushError('bad-subscription')
  return { endpoint, keys: { p256dh, auth } }
}

/** True when the API refused the body as `invalid_subscription` (another user holds the endpoint, or it is malformed). */
function isInvalidSubscription(error: unknown): boolean {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data
  const inner = (data as { error?: unknown } | null | undefined)?.error
  return readApiErrorCode(data) === 'invalid_subscription' || readApiErrorCode(inner) === 'invalid_subscription'
}

/** The registration once a worker is active. A first install has none yet, and `ready` then never settles without a limit. */
async function awaitActiveRegistration(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PushError('worker-timeout')), WORKER_WAIT_MS)
  })
  try {
    return await Promise.race([navigator.serviceWorker.ready, limit])
  } finally {
    clearTimeout(timer)
  }
}

async function subscribeOnce(registration: ServiceWorkerRegistration, applicationServerKey: Uint8Array<ArrayBuffer>) {
  try {
    return await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
  } catch {
    throw new PushError('subscribe-failed')
  }
}

/** Drops whatever subscription the browser holds; a failure here must not hide the error that led to it. */
async function removeLocalSubscription(registration: ServiceWorkerRegistration | null): Promise<void> {
  try {
    const subscription = registration ? await registration.pushManager.getSubscription() : null
    await subscription?.unsubscribe()
  } catch {
    // Nothing more to do: the caller rethrows the original failure.
  }
  pushRegistrationCache.subscribed = false
}

/**
 * Enable notifications (AC-02 to AC-04, BR-01, D-16, D-17). Call it from the click handler itself: everything up to
 * `Notification.requestPermission` is synchronous, so the click keeps its user activation (Safari needs it). Returns an
 * outcome for the states; throws for a failure the owner should see, after removing any local subscription.
 */
export async function enablePush(userId: string): Promise<EnableOutcome> {
  if (busy) return { kind: 'busy' }
  busy = true
  let registration: ServiceWorkerRegistration | null = null
  try {
    // 1. Synchronous: read the held registration. A page on the new build can still sit on an old active worker with no
    // push handler, so while a newer worker waits (or installs beside an active one) nothing is asked or subscribed.
    const held = pushRegistrationCache.registration
    if (held) {
      const { waiting, installing, active } = held
      if (waiting || (installing && active)) return { kind: 'reload-needed' }
    }
    // 2. The prompt, with nothing awaited before it. This is the only call to it in the app.
    const asked = Notification.requestPermission()
    // 3. Only after the click: look for a newer worker for the next press. Not awaited.
    if (held) held.update().catch(() => {})

    const permission = await asked
    if (permission === 'denied') return { kind: 'blocked' }
    if (permission !== 'granted') return { kind: 'off' }

    registration = held?.active ? held : await awaitActiveRegistration()
    pushRegistrationCache.registration = registration

    const applicationServerKey = decodeVapidKey(await liveService.getPushVapidKey())
    // A subscription left from another owner or key would make `subscribe` fail or reuse the wrong one: start fresh.
    await (await registration.pushManager.getSubscription())?.unsubscribe()

    let subscription = await subscribeOnce(registration, applicationServerKey)
    try {
      await liveService.subscribePush(toBody(subscription))
    } catch (error) {
      if (!isInvalidSubscription(error)) throw error
      // Another user holds this endpoint: one fresh subscription and one more POST, in the same click.
      await subscription.unsubscribe()
      subscription = await subscribeOnce(registration, applicationServerKey)
      await liveService.subscribePush(toBody(subscription))
    }
    localStorage.setItem(PUSH_OWNER_KEY, userId)
    pushRegistrationCache.subscribed = true
    return { kind: 'on' }
  } catch (error) {
    logPushError('enable', error)
    await removeLocalSubscription(registration)
    throw error
  } finally {
    busy = false
  }
}

/**
 * Disable notifications (AC-05): the server forgets the endpoint first, so an offline failure leaves everything as it
 * was (still subscribed, marker kept) and the owner can retry. Then the browser drops it and the marker goes.
 */
export async function disablePush(): Promise<DisableOutcome> {
  if (busy) return { kind: 'busy' }
  busy = true
  try {
    const registration = pushRegistrationCache.registration
    const subscription = registration ? await registration.pushManager.getSubscription() : null
    if (subscription) {
      await liveService.unsubscribePush(toBody(subscription))
      await subscription.unsubscribe()
    }
    localStorage.removeItem(PUSH_OWNER_KEY)
    pushRegistrationCache.subscribed = false
    return { kind: 'off' }
  } catch (error) {
    logPushError('disable', error)
    throw error
  } finally {
    busy = false
  }
}

/** Logs a failure of the sync or the cleanup by reason only: never the endpoint, the keys or the cause (they carry both). */
function logPushFailure(operation: string, error: unknown): void {
  Logger.warn(`[push] ${operation} failed`, { reason: error instanceof PushError ? error.reason : 'failed' })
}

/** The browser can do web push here: a worker, a PushManager and Notifications, outside Electron (BR-05). */
function pushIsPossible(): boolean {
  return (
    !isElectron() &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  )
}

/** True when the key a subscription was made with is the API key. */
function sameKey(held: ArrayBuffer, wanted: Uint8Array): boolean {
  const bytes = new Uint8Array(held)
  return bytes.length === wanted.length && bytes.every((byte, i) => byte === wanted[i])
}

/** Clears the owner marker, but only when it is this user's (D-17): another user's marker is theirs to keep. */
function clearOwnMarker(userId: string): void {
  if (localStorage.getItem(PUSH_OWNER_KEY) === userId) localStorage.removeItem(PUSH_OWNER_KEY)
}

/**
 * The sync at each signed-in app open (AC-13, AC-14, D-08, D-10): the client heartbeat, and the repair of a revoked
 * permission or a rotated key. It never asks for a permission and never registers a worker; with no subscription it does
 * nothing. Every failure is silent and logged. Skipped while an enable or a disable runs, and safe to call twice.
 */
export async function syncPush(userId: string): Promise<void> {
  if (busy || !pushIsPossible()) return
  busy = true
  try {
    const registration = await navigator.serviceWorker.getRegistration(SW_SCOPE)
    const subscription = registration ? await registration.pushManager.getSubscription() : null
    if (!registration || !subscription) return

    if (Notification.permission !== 'granted') {
      // The permission was taken back: the browser drops its side, and the server forgets the endpoint.
      const body = toBody(subscription)
      await removeLocalSubscription(registration)
      clearOwnMarker(userId)
      await liveService.unsubscribePush(body)
      return
    }

    if (localStorage.getItem(PUSH_OWNER_KEY) !== userId) {
      // Nobody enabled it here as this user (marker missing or another user's): not this user's row, so no DELETE.
      await removeLocalSubscription(registration)
      return
    }

    const held = subscription.options.applicationServerKey
    const apiKey = held ? decodeVapidKey(await liveService.getPushVapidKey()) : null
    if (held && apiKey && !sameKey(held, apiKey)) {
      await replaceSubscription(registration, subscription, apiKey, userId)
      return
    }
    await liveService.subscribePush(toBody(subscription))
    pushRegistrationCache.subscribed = true
  } catch (error) {
    logPushFailure('sync', error)
  } finally {
    busy = false
  }
}

/** Key rotation: the old endpoint is deleted first, then the browser resubscribes with the new key and the API gets it. */
async function replaceSubscription(
  registration: ServiceWorkerRegistration,
  old: PushSubscription,
  applicationServerKey: Uint8Array<ArrayBuffer>,
  userId: string,
): Promise<void> {
  await liveService.unsubscribePush(toBody(old))
  await removeLocalSubscription(registration)
  let renewed: PushSubscription
  try {
    renewed = await subscribeOnce(registration, applicationServerKey)
  } catch (error) {
    // Outside a gesture some browsers refuse (Safari): the state stays off until the owner presses Enable.
    clearOwnMarker(userId)
    throw error
  }
  pushRegistrationCache.subscribed = true
  await liveService.subscribePush(toBody(renewed))
}

async function closeDeliveredNotifications(registration: ServiceWorkerRegistration): Promise<void> {
  for (const notification of await registration.getNotifications()) {
    try {
      notification.close()
    } catch (error) {
      logPushFailure('logout cleanup', error)
    }
  }
}

/**
 * The cleanup of an explicit logout (AC-15, BR-04, D-09). Whatever the server does, the browser drops the subscription,
 * the delivered notifications close and the owner marker goes; the DELETE (no auth recovery: the tokens are about to
 * go) runs beside them and the whole call is bounded by `timeoutMs`, so a slow or failing DELETE never delays logout.
 */
export async function cleanupPushOnLogout({ timeoutMs }: { timeoutMs: number }): Promise<void> {
  if (isElectron()) return
  localStorage.removeItem(PUSH_OWNER_KEY)
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  // One failing step is logged and never stops the others.
  const attempt = (step: () => Promise<unknown>) => Promise.resolve().then(step).catch((error: unknown) => logPushFailure('logout cleanup', error))
  const work = attempt(async () => {
    const registration = (await navigator.serviceWorker.getRegistration(SW_SCOPE)) ?? null
    if (!registration) return
    const steps = [attempt(() => closeDeliveredNotifications(registration))]
    const subscription = await registration.pushManager.getSubscription()
    if (subscription) {
      steps.push(attempt(() => liveService.unsubscribePush(toBody(subscription), { skipAuthRecovery: true })))
      steps.push(attempt(() => subscription.unsubscribe()))
    }
    await Promise.all(steps)
  })
  try {
    await Promise.race([work, limit])
  } finally {
    clearTimeout(timer)
  }
}
