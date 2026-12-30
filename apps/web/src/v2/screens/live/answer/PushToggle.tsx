import { notifyError, RowMenu, toast, type RowMenuItem } from '@v2/ui'

import { usePushSubscription } from '@/hooks/use-push-subscription'
import { getUpdateAction } from '@/lib/pwa/update-action'

// The Live header entry for web push (ALY-275 AC-01 to AC-06, D-11, D-12, D-16): one RowMenu with one entry per state.
// The logic lives in `lib/pwa/push-client` behind `usePushSubscription`; this file only maps states to entries and
// failures to toasts. The install sheet belongs to the screen, which passes `onInstall`. Nothing here asks for the
// permission except the click on Enable (BR-01): mounting reads state only.

const RELOAD_TEXT = 'Reload Allye to turn on notifications'
const OPERATION = { operation: 'live.push' }

const BLOCKED: RowMenuItem = {
  id: 'blocked',
  label: 'Notifications are blocked in your browser settings',
  disabled: true,
  disabledReason: 'Allow notifications for Allye in your browser settings, then reload this page.',
}
const UNSUPPORTED: RowMenuItem = {
  id: 'unsupported',
  label: "Notifications aren't supported here",
  disabled: true,
  disabledReason: 'This browser cannot receive push notifications.',
}

/** The client's own failures carry fixed, specific copy; everything else (the API, the network) goes through `toUserError`. */
function report(error: unknown): void {
  if (error instanceof Error && error.name === 'PushError') {
    toast.error(error.message)
    return
  }
  notifyError(error, OPERATION)
}

function askReload(): void {
  const reload = getUpdateAction()
  toast(RELOAD_TEXT, reload ? { action: { label: 'Reload', onClick: () => void reload().catch(() => {}) } } : undefined)
}

export interface PushToggleProps {
  /** Opens the install sheet (AC-06). */
  onInstall: () => void
}

export function PushToggle({ onInstall }: PushToggleProps) {
  const { state, busy, enable, disable } = usePushSubscription()

  if (state === 'hidden') return null

  const onEnable = () => {
    // Called straight from the click: the hook starts the client synchronously, so the prompt keeps the user activation.
    enable()
      .then((outcome) => {
        if (outcome?.kind === 'reload-needed') askReload()
      })
      .catch(report)
  }
  const onDisable = () => {
    disable().catch(report)
  }

  let item: RowMenuItem
  switch (state) {
    case 'on':
      item = { id: 'disable', label: 'Disable notifications', disabled: busy, onSelect: onDisable }
      break
    case 'blocked':
      item = BLOCKED
      break
    case 'unsupported':
      item = UNSUPPORTED
      break
    case 'needs-install':
      item = { id: 'install', label: 'Install Allye to get notifications', onSelect: onInstall }
      break
    default:
      item = { id: 'enable', label: 'Enable notifications', disabled: busy, onSelect: onEnable }
  }

  return <RowMenu label="Notifications" triggerVariant="outline" items={[item]} />
}
