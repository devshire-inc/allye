/**
 * Device-local KB preferences (ALY-44 D-64): Favourites and Recent keep only short ids, per tenant
 * and user (and per team, ALY-156 D-05); titles are fetched on render. No server table in v1.
 * Everything under `allye:kb:` is removed on logout (`clearKbLocalPrefs`).
 */
import { extractShortId } from '@/lib/kb-url'
import type { TeamScope } from '@/lib/team-scope-store'

export const KB_PREFS_PREFIX = 'allye:kb:'
export const KB_RECENT_LIMIT = 5
export const KB_FAVOURITES_LIMIT = 50

export const KB_SIDEBAR_MIN_WIDTH = 200
export const KB_SIDEBAR_MAX_WIDTH = 480
export const KB_SIDEBAR_DEFAULT_WIDTH = 256

export interface KbPrefsScope {
  tenantId?: string | null
  userId?: string | null
  /**
   * Team of the Recent and Favourites lists only (ALY-156 BR-08, D-05): `undefined` keeps the
   * un-suffixed key (team scope unset), a team id suffixes it, `null` (pending) reads and stores nothing.
   */
  teamId?: string | null
}

/** `KbPrefsScope.teamId` from the team-scope store: unset → `undefined`, pending → `null`, ready → its team. */
export function kbPrefsTeamId(scope: TeamScope): string | null | undefined {
  if (scope.status === 'pending') return null
  return scope.status === 'ready' && scope.teamId ? scope.teamId : undefined
}

export type KbIdListKind = 'favourites' | 'recent'

let version = 0
const listeners = new Set<() => void>()

function emit(): void {
  version += 1
  listeners.forEach((listener) => listener())
}

/** Re-render trigger for `useSyncExternalStore` (same tab writes and other tabs' `storage` events). */
export function subscribeKbPrefs(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(KB_PREFS_PREFIX)) emit()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function getKbPrefsVersion(): number {
  return version
}

function scopedKey(name: string, scope: KbPrefsScope): string | null {
  if (!scope.tenantId || !scope.userId) return null
  return `${KB_PREFS_PREFIX}${name}:${scope.tenantId}:${scope.userId}`
}

/** The un-suffixed list is never read once a team is set (D-05: no migration, it restarts empty). */
function listKey(kind: KbIdListKind, scope: KbPrefsScope): string | null {
  const key = scopedKey(kind, scope)
  if (!key || scope.teamId === undefined) return key
  return scope.teamId ? `${key}:${scope.teamId}` : null
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeRaw(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Storage full or blocked: the preference is simply not kept.
  }
}

/** Short ids only: anything else found in storage is discarded. */
export function getKbIds(scope: KbPrefsScope, kind: KbIdListKind): string[] {
  const key = listKey(kind, scope)
  const raw = key ? readRaw(key) : null
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const ids = parsed.filter((v): v is string => typeof v === 'string' && extractShortId(v) === v)
    const unique = [...new Set(ids)]
    return kind === 'recent' ? unique.slice(0, KB_RECENT_LIMIT) : unique
  } catch {
    return []
  }
}

function setKbIds(scope: KbPrefsScope, kind: KbIdListKind, ids: string[]): void {
  const key = listKey(kind, scope)
  if (!key) return
  writeRaw(key, JSON.stringify(ids))
  emit()
}

/** Most recent first, deduplicated, capped at `KB_RECENT_LIMIT`. */
export function addKbRecent(scope: KbPrefsScope, shortId: string): void {
  if (extractShortId(shortId) !== shortId) return
  const current = getKbIds(scope, 'recent')
  if (current[0] === shortId) return
  setKbIds(scope, 'recent', [shortId, ...current.filter((id) => id !== shortId)].slice(0, KB_RECENT_LIMIT))
}

export function isKbFavourite(scope: KbPrefsScope, shortId: string): boolean {
  return getKbIds(scope, 'favourites').includes(shortId)
}

/** Returns the new state (`true` = now a favourite). */
export function toggleKbFavourite(scope: KbPrefsScope, shortId: string): boolean {
  if (extractShortId(shortId) !== shortId) return false
  const current = getKbIds(scope, 'favourites')
  if (current.includes(shortId)) {
    setKbIds(scope, 'favourites', current.filter((id) => id !== shortId))
    return false
  }
  setKbIds(scope, 'favourites', [shortId, ...current].slice(0, KB_FAVOURITES_LIMIT))
  return true
}

/** Drops an entry whose page answered not found. */
export function removeKbId(scope: KbPrefsScope, kind: KbIdListKind, shortId: string): void {
  const current = getKbIds(scope, kind)
  if (current.includes(shortId)) setKbIds(scope, kind, current.filter((id) => id !== shortId))
}

// Right rail visibility (read by the rail, ALY-44.6). Visible by default.
export function getKbRailVisible(scope: KbPrefsScope): boolean {
  const key = scopedKey('rail', scope)
  return (key ? readRaw(key) : null) !== 'hidden'
}

export function setKbRailVisible(scope: KbPrefsScope, visible: boolean): void {
  const key = scopedKey('rail', scope)
  if (!key) return
  writeRaw(key, visible ? 'visible' : 'hidden')
  emit()
}

// Sidebar layout (device-wide).
const WIDTH_KEY = `${KB_PREFS_PREFIX}sidebar-width`
const COLLAPSED_KEY = `${KB_PREFS_PREFIX}sidebar-collapsed`

/** Clamps a requested sidebar width to the allowed range; non-finite input gives the default. */
export function clampKbSidebarWidth(
  width: number,
  min = KB_SIDEBAR_MIN_WIDTH,
  max = KB_SIDEBAR_MAX_WIDTH,
): number {
  if (!Number.isFinite(width)) return KB_SIDEBAR_DEFAULT_WIDTH
  return Math.min(max, Math.max(min, Math.round(width)))
}

export function getKbSidebarWidth(): number {
  const raw = readRaw(WIDTH_KEY)
  return raw === null ? KB_SIDEBAR_DEFAULT_WIDTH : clampKbSidebarWidth(Number(raw))
}

export function setKbSidebarWidth(width: number): void {
  writeRaw(WIDTH_KEY, String(clampKbSidebarWidth(width)))
}

export function getKbSidebarCollapsed(): boolean {
  return readRaw(COLLAPSED_KEY) === 'true'
}

export function setKbSidebarCollapsed(collapsed: boolean): void {
  writeRaw(COLLAPSED_KEY, String(collapsed))
}

/** Logout: removes every KB preference of every tenant and user from this device. */
export function clearKbLocalPrefs(options: { keepRecovery?: boolean } = {}): void {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key && key.startsWith(KB_PREFS_PREFIX)) keys.push(key)
    }
    keys.forEach((key) => localStorage.removeItem(key))
  } catch {
    // Nothing to clear when storage is unavailable.
  }
  // Session-scoped KB data (recovered editor text) goes with them, unless a forced logout keeps it (ALY-134).
  if (options.keepRecovery) {
    emit()
    return
  }
  try {
    const keys: string[] = []
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i)
      if (key && key.startsWith(KB_PREFS_PREFIX)) keys.push(key)
    }
    keys.forEach((key) => sessionStorage.removeItem(key))
  } catch {
    // Nothing to clear when storage is unavailable.
  }
  emit()
}
