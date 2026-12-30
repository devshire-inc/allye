import { useLiveRequestNotify } from '@/hooks/use-live-request-notify'

/** Renders nothing. `AppShell` mounts it in Electron only, so a new Live request is noticed on any signed-in route (AC-11). */
export function LiveRequestNotifier() {
  useLiveRequestNotify()
  return null
}
