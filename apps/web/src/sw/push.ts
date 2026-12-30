import { checkPushTag, checkPushUrl } from '../lib/pwa/push-url'
import { SW_SCOPE } from '../lib/pwa/sw-protocol'

// The push and notificationclick handlers of the one worker (ALY-275 D-05, D-06, D-07).
// - A push always shows a notification (BR-02), built only from the constants below plus a tag and a url that passed
//   the checks of push-url.ts; no text from the payload is ever rendered (BR-03).
// - A tap closes the notification, focuses a window under the worker scope and messages it with the url stored in
//   `notification.data` (checked on push, not again here), or else opens a window (AC-09).
// The handlers take their browser dependencies as arguments: nothing here reads `self` at module load.

/** D-06: the only text the worker renders. */
export const NOTIFICATION_TITLE = 'Allye'
export const NOTIFICATION_BODY = 'A session needs you'
export const NOTIFICATION_ICON = '/hq/icons/icon-192.png'
/** The only message the worker posts to a page; the page checks the url again (D-07). */
export const NAVIGATE_MESSAGE_TYPE = 'ALLYE_NAVIGATE'

/** `renotify` is missing from some lib.webworker versions of NotificationOptions. */
export interface PushNotificationOptions extends NotificationOptions {
  renotify?: boolean
}

/** The part of a PushEvent the handler reads. */
export interface PushEventLike {
  data?: { json(): unknown } | null
  waitUntil(promise: Promise<unknown>): void
}

export interface PushDeps {
  showNotification(title: string, options: PushNotificationOptions): Promise<void>
}

/** The JSON payload when there is one, else null; a missing, empty or malformed body is not an error. */
function readPayload(event: PushEventLike): Record<string, unknown> | null {
  try {
    const payload: unknown = event.data?.json()
    return typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** AC-07: shows the constant notification for any payload, or none, inside `waitUntil`. */
export function handlePush(event: PushEventLike, deps: PushDeps): void {
  const payload = readPayload(event)
  const options: PushNotificationOptions = {
    body: NOTIFICATION_BODY,
    icon: NOTIFICATION_ICON,
    renotify: true,
    tag: checkPushTag(payload?.tag),
    data: { url: checkPushUrl(payload?.url) },
  }
  event.waitUntil(deps.showNotification(NOTIFICATION_TITLE, options))
}

/** The part of a window client the tap handler uses. */
export interface ClickWindow {
  readonly url: string
  focus(): Promise<unknown>
  postMessage(message: unknown): void
}

export interface ClickDeps {
  /** The origin of the worker: a window of another origin is never a target. */
  origin: string
  matchAll(options: { type: 'window'; includeUncontrolled: true }): Promise<readonly ClickWindow[]>
  openWindow(url: string): Promise<unknown>
}

export interface ClickEventLike {
  notification: { close(): void; data?: unknown }
  waitUntil(promise: Promise<unknown>): void
}

/** The url stored by the push handler; a missing or odd `data` falls back to Live. */
function storedUrl(data: unknown): string {
  const url = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).url : undefined
  return checkPushUrl(url)
}

/** True for a window of this app: the worker's origin and the same scope prefix. */
function underScope(href: string, origin: string): boolean {
  try {
    const parsed = new URL(href)
    return parsed.origin === origin && parsed.pathname.startsWith(SW_SCOPE)
  } catch {
    return false
  }
}

/** AC-09: closes the notification, then focuses and messages a window under the scope, or opens one. */
export function handleNotificationClick(event: ClickEventLike, deps: ClickDeps): void {
  event.notification.close()
  const url = storedUrl(event.notification.data)

  const focusExisting = async (): Promise<boolean> => {
    try {
      const windows = await deps.matchAll({ type: 'window', includeUncontrolled: true })
      const target = windows.find((candidate) => underScope(candidate.url, deps.origin))
      if (target === undefined) return false
      await target.focus()
      target.postMessage({ type: NAVIGATE_MESSAGE_TYPE, url })
      return true
    } catch {
      return false
    }
  }

  event.waitUntil(
    focusExisting().then((done) => (done ? undefined : deps.openWindow(url))),
  )
}
