import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { subscribeKbPrefs } from '@/lib/kb-local-prefs'
import { teamScopeStore } from '@/lib/team-scope-store'
import { readKbExpanded, writeKbExpanded } from './kb-sidebar-state'

/**
 * In-session state of the KB tree pane levels (ALY-159 BR-03, BR-15, D-06): scroll and selection of each
 * visited level plus the stack of drilled folders, so Back restores the previous level. An external store,
 * not component state, because the Sheet drawer below md unmounts the pane. In memory only: nothing is
 * persisted, ids and numbers only.
 *
 * Clearing (AC-21): the store follows the team-scope store (the seam AuthProvider already feeds, never the
 * auth context). Any change of its team or status, including the `unset` transition on sign-out, resets
 * everything. Every write carries the team id the caller captured; a write whose team is not the current
 * one (a late response of the previous team) is dropped.
 */

export const KB_PANE_MAX_DEPTH = 8

export interface KbLevelState {
  scrollTop?: number
  selectedId?: string | null
}

/** A drilled folder: the level it was left from and the folder row that was activated. */
export interface KbDrillEntry {
  parentId: string | null
  rowId: string
}

/**
 * A request to show a page's level in the pane with the page selected, without opening the page (ALY-160.7,
 * Alt+Enter on a search hit; slice .8 reuses it for Restore). One at a time, newest wins, consumed by the pane.
 */
export interface KbRevealIntent {
  spaceKey: string
  pageId: string
  /** Increases with every request, so the pane consumes exactly the intent it acted on. */
  seq: number
  /** Request time: an intent nobody consumed (pane closed on a phone) is not acted on later. */
  at: number
}

/** An unconsumed intent older than this is ignored. */
export const KB_REVEAL_TTL_MS = 15_000

type Snapshot = { readonly version: number }

let levels = new Map<string, KbLevelState>()
let stacks = new Map<string, KbDrillEntry[]>()
let reveal: KbRevealIntent | null = null
let revealSeq = 0
/** The URL target (`<space>|<level>`) the phone list last revealed (ALY-253.6): a remount for it reveals nothing. */
let revealedTarget: string | null = null
let version = 0
let snapshot: Snapshot = { version }
const listeners = new Set<() => void>()

function currentTeamId(): string | null {
  const s = teamScopeStore.getState()
  return s.status === 'ready' ? s.teamId : null
}

function emit() {
  version += 1
  snapshot = { version }
  listeners.forEach((l) => l())
}

function levelKey(spaceKey: string, parentId: string | null): string {
  return `${spaceKey}|${parentId ?? 'root'}`
}

function reset() {
  revealedTarget = null
  if (levels.size === 0 && stacks.size === 0 && reveal === null) return
  levels = new Map()
  stacks = new Map()
  reveal = null
  emit()
}

// Team switch and sign-out both change the team scope; the store only lives for one scope.
let scopeKey = `${teamScopeStore.getState().status}|${currentTeamId()}`
teamScopeStore.subscribe(() => {
  const next = `${teamScopeStore.getState().status}|${currentTeamId()}`
  if (next === scopeKey) return
  scopeKey = next
  reset()
})

function accepts(teamId: string | null): boolean {
  return teamId === currentTeamId()
}

export const kbPaneState = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  getSnapshot: (): Snapshot => snapshot,
  /** Read for the current team; another team's id reads nothing. */
  getLevel(teamId: string | null, spaceKey: string, parentId: string | null): KbLevelState | undefined {
    return accepts(teamId) ? levels.get(levelKey(spaceKey, parentId)) : undefined
  },
  setLevel(teamId: string | null, spaceKey: string, parentId: string | null, patch: KbLevelState): void {
    if (!accepts(teamId)) return
    const key = levelKey(spaceKey, parentId)
    levels.set(key, { ...levels.get(key), ...patch })
    emit()
  },
  /** Scroll offset only: nothing renders from it, so it never emits (a scroll event must not re-render). */
  setScroll(teamId: string | null, spaceKey: string, parentId: string | null, scrollTop: number): void {
    if (!accepts(teamId)) return
    const key = levelKey(spaceKey, parentId)
    levels.set(key, { ...levels.get(key), scrollTop })
  },
  getStack(spaceKey: string): readonly KbDrillEntry[] {
    return stacks.get(spaceKey) ?? []
  },
  /** Drilling into a folder; beyond 8 levels the oldest entry is dropped. */
  push(teamId: string | null, spaceKey: string, entry: KbDrillEntry): void {
    if (!accepts(teamId)) return
    const next = [...(stacks.get(spaceKey) ?? []), entry].slice(-KB_PANE_MAX_DEPTH)
    stacks.set(spaceKey, next)
    emit()
  },
  /** Back: removes the last drill and the state of the level left; returns the entry to restore. */
  pop(teamId: string | null, spaceKey: string): KbDrillEntry | undefined {
    if (!accepts(teamId)) return undefined
    const stack = stacks.get(spaceKey) ?? []
    const entry = stack[stack.length - 1]
    if (!entry) return undefined
    stacks.set(spaceKey, stack.slice(0, -1))
    levels.delete(levelKey(spaceKey, entry.rowId))
    emit()
    return entry
  },
  /** The pending reveal for the current team; another team's id reads nothing. */
  getReveal(teamId: string | null): KbRevealIntent | null {
    return accepts(teamId) && reveal && Date.now() - reveal.at <= KB_REVEAL_TTL_MS ? reveal : null
  },
  requestReveal(teamId: string | null, spaceKey: string, pageId: string): void {
    if (!accepts(teamId)) return
    revealSeq += 1
    reveal = { spaceKey, pageId, seq: revealSeq, at: Date.now() }
    emit()
  },
  /** The URL target the phone list last revealed, for the current team; another team's id reads nothing. */
  getRevealedTarget(teamId: string | null): string | null {
    return accepts(teamId) ? revealedTarget : null
  },
  /** Records (or clears) the revealed URL target. Nothing renders from it, so it never emits. */
  setRevealedTarget(teamId: string | null, target: string | null): void {
    if (!accepts(teamId)) return
    revealedTarget = target
  },
  /** Drops the intent when it is still the one with `seq` (a newer request stays). */
  consumeReveal(seq: number): void {
    if (reveal?.seq !== seq) return
    reveal = null
    emit()
  },
  reset,
}

export interface KbPaneStateApi {
  teamId: string | null
  getLevel: (spaceKey: string, parentId: string | null) => KbLevelState | undefined
  setLevel: (spaceKey: string, parentId: string | null, patch: KbLevelState) => void
  setScroll: (spaceKey: string, parentId: string | null, scrollTop: number) => void
  getStack: (spaceKey: string) => readonly KbDrillEntry[]
  push: (spaceKey: string, entry: KbDrillEntry) => void
  pop: (spaceKey: string) => KbDrillEntry | undefined
  /** Pending reveal request, if any (ALY-160.7); the pane acts on it and consumes it. */
  reveal: KbRevealIntent | null
  requestReveal: (spaceKey: string, pageId: string) => void
  consumeReveal: (seq: number) => void
  /** The URL target the phone list last revealed (`<space>|<level>`), so a remount for it neither scrolls nor expands. */
  getRevealedTarget: () => string | null
  setRevealedTarget: (target: string | null) => void
}

/**
 * Pane state scoped to the current team. The functions capture the team of the render that created them,
 * so a call from a stale closure after a team switch is dropped.
 */
export function useKbPaneState(): KbPaneStateApi {
  const snap = useSyncExternalStore(kbPaneState.subscribe, kbPaneState.getSnapshot, kbPaneState.getSnapshot)
  const scope = useSyncExternalStore(teamScopeStore.subscribe, teamScopeStore.getState, teamScopeStore.getState)
  const teamId = scope.status === 'ready' ? scope.teamId : null
  const getLevel = useCallback<KbPaneStateApi['getLevel']>(
    (s, p) => kbPaneState.getLevel(teamId, s, p),
    // `snap` re-creates the reader after each change so memoized consumers re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [teamId, snap],
  )
  return useMemo(
    () => ({
      teamId,
      getLevel,
      setLevel: (s, p, patch) => kbPaneState.setLevel(teamId, s, p, patch),
      setScroll: (s, p, scrollTop) => kbPaneState.setScroll(teamId, s, p, scrollTop),
      getStack: (s) => kbPaneState.getStack(s),
      push: (s, e) => kbPaneState.push(teamId, s, e),
      pop: (s) => kbPaneState.pop(teamId, s),
      reveal: kbPaneState.getReveal(teamId),
      requestReveal: (s, pageId) => kbPaneState.requestReveal(teamId, s, pageId),
      consumeReveal: (seq) => kbPaneState.consumeReveal(seq),
      getRevealedTarget: () => kbPaneState.getRevealedTarget(teamId),
      setRevealedTarget: (target) => kbPaneState.setRevealedTarget(teamId, target),
    }),
    // `getLevel` changes with every store change, which also re-reads the pending reveal.
    [teamId, getLevel],
  )
}

// ── Tree expansion per space key (ALY-253 BR-07, BR-14, D-15) ───────────────────────────────────────

/**
 * Expanded rows of the KB tree, per space key, kept on this device (`readKbExpanded`/`writeKbExpanded`, under
 * the `allye:kb:` prefix so logout clears them). A space row's own flag is `space:<key>` in that key's set.
 * Unlike the drill state above it is NOT reset by a team switch: project keys are unique in the workspace and
 * Company/Personal are shared (BR-14). Sets are immutable: `expandedFor` keeps its identity until that space
 * changes, so memoized rows stay. A module API, so mutation callbacks (create expands the parent) can use it.
 */
const expandedSets = new Map<string, ReadonlySet<string>>()
let expansionSnapshot: Snapshot = { version: 0 }
const expansionListeners = new Set<() => void>()

function emitExpansion() {
  expansionSnapshot = { version: expansionSnapshot.version + 1 }
  expansionListeners.forEach((l) => l())
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

function expandedSet(spaceKey: string): ReadonlySet<string> {
  let set = expandedSets.get(spaceKey)
  if (!set) {
    set = readKbExpanded(spaceKey)
    expandedSets.set(spaceKey, set)
  }
  return set
}

/** Writes one space's set (memory and device); `false` when nothing changed. */
function storeExpanded(spaceKey: string, next: ReadonlySet<string>): boolean {
  if (sameSet(expandedSet(spaceKey), next)) return false
  expandedSets.set(spaceKey, next)
  writeKbExpanded(spaceKey, next)
  return true
}

// Logout (`clearKbLocalPrefs`) and other tabs change the stored sets: re-read what this tab holds.
subscribeKbPrefs(() => {
  let changed = false
  for (const [spaceKey, set] of expandedSets) {
    const stored = readKbExpanded(spaceKey)
    if (!sameSet(set, stored)) {
      expandedSets.set(spaceKey, stored)
      changed = true
    }
  }
  if (changed) emitExpansion()
})

export const kbExpansion = {
  subscribe(listener: () => void): () => void {
    expansionListeners.add(listener)
    return () => {
      expansionListeners.delete(listener)
    }
  },
  getSnapshot: (): Snapshot => expansionSnapshot,
  expandedFor: (spaceKey: string): ReadonlySet<string> => expandedSet(spaceKey),
  isExpanded: (spaceKey: string, rowId: string): boolean => expandedSet(spaceKey).has(rowId),
  toggle(spaceKey: string, rowId: string): void {
    const next = new Set(expandedSet(spaceKey))
    if (next.has(rowId)) next.delete(rowId)
    else next.add(rowId)
    if (storeExpanded(spaceKey, next)) emitExpansion()
  },
  /** Adds `rowIds` (reveal, deep link, a created page's parent) and keeps every other expanded row. */
  expand(spaceKey: string, rowIds: readonly string[]): void {
    const next = new Set(expandedSet(spaceKey))
    rowIds.forEach((id) => next.add(id))
    if (storeExpanded(spaceKey, next)) emitExpansion()
  },
  /** Collapse-all: every space and folder of these spaces, stored empty. */
  collapseAll(spaceKeys: readonly string[]): void {
    let changed = false
    for (const spaceKey of spaceKeys) if (storeExpanded(spaceKey, new Set())) changed = true
    if (changed) emitExpansion()
  },
}

export interface KbExpansionApi {
  /** Bumps on every change: a memo dependency. */
  version: number
  expandedFor: (spaceKey: string) => ReadonlySet<string>
  isExpanded: (spaceKey: string, rowId: string) => boolean
  toggle: (spaceKey: string, rowId: string) => void
  expand: (spaceKey: string, rowIds: readonly string[]) => void
  collapseAll: (spaceKeys: readonly string[]) => void
}

/** The expansion store for a component; re-renders on every change. */
export function useKbExpansion(): KbExpansionApi {
  const snap = useSyncExternalStore(kbExpansion.subscribe, kbExpansion.getSnapshot, kbExpansion.getSnapshot)
  return useMemo(
    () => ({
      version: snap.version,
      expandedFor: kbExpansion.expandedFor,
      isExpanded: kbExpansion.isExpanded,
      toggle: kbExpansion.toggle,
      expand: kbExpansion.expand,
      collapseAll: kbExpansion.collapseAll,
    }),
    [snap],
  )
}
