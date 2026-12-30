// Public API of the screen switch (route ids, registry-backed routes and layout, root toaster): the only v2 module non-v2 code may import (D-04). Named re-exports only.
export { ROUTE_IDS, type RouteId } from '@v2/switch/route-ids'
export { clearRetiredSwitchKeys } from '@v2/switch/store'
export { UiRoute } from '@v2/switch/UiRoute'
export { VersionedLayout } from '@v2/switch/VersionedLayout'
export { RootToaster } from '@v2/switch/RootToaster'
export { PwaBridge } from '@v2/switch/PwaBridge'
export { DeepLinkForwarder } from '@v2/switch/DeepLinkForwarder'
export { SwMessageBridge } from '@v2/switch/SwMessageBridge'
export { SessionUnavailable } from '@v2/switch/SessionUnavailable'
export {
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  THEMES,
  isThemeId,
  modeOf,
  resolveTheme,
  type ThemeId,
} from '@v2/tokens'
