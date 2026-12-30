import { sameMarkdown } from '@/lib/markdown-normalize'

/**
 * Device-local draft store of the autosave engine (ALY-134; BR-03, BR-07, D-03, D-04).
 *
 * Unsaved text is mirrored here synchronously on every change and cleared only after a successful save.
 * Entries are keyed by tenant, user and team (`allye.draft.v1:<tenant>:<user>:<team>:<entity>:<field>`), another
 * user's entry is never read, they expire, and a user-initiated logout or team switch wipes them (`clearAll`,
 * `clearForTeam`, after `flushAll`). A forced logout (401, failed refresh) keeps the same user's drafts.
 *
 * A module-level GENERATION counter is bumped by every wipe and by the removal of the access token in another
 * tab; every mirror captures it at creation and `write()` returns false (no write) once it changed. The wipe
 * is synchronous, so a late flush can never re-create an entry after it.
 */

export const DRAFT_KEY_PREFIX = 'allye.draft.v1:'
/** Session-scoped KB recovery entries (`KbPageSession`); a user-initiated wipe removes them as well. */
const KB_RECOVERY_PREFIXES = ['allye:kb:recover:', 'allye.kb.recovery']

export const DRAFT_FIELD_MAX_CHARS = 500_000
export const DRAFT_STORE_MAX_CHARS = 1_000_000
export const DRAFT_TTL_DURABLE_MS = 7 * 24 * 60 * 60 * 1000
export const DRAFT_TTL_SESSION_MS = 24 * 60 * 60 * 1000

export type DraftKind = 'spec' | 'skill' | 'epic' | 'memory' | 'task-notes' | 'comment'

/** Comment and task-notes drafts stay in sessionStorage; everything else is durable on the device. */
const SESSION_KINDS: ReadonlySet<DraftKind> = new Set(['task-notes', 'comment'])
const KINDS: ReadonlySet<string> = new Set<DraftKind>(['spec', 'skill', 'epic', 'memory', 'task-notes', 'comment'])

/** What `read()` returns: the unsaved text and the server base it was typed on (opaque; null = none). */
export interface StoredDraft {
  text: string
  base: string | null
  /** Epoch ms of the write. */
  savedAt: number
  tabId: string
  seq: number
}

export interface DraftScope {
  tenant: string
  user: string
  team: string
  entity: string
  field: string
  kind: DraftKind
}

export type DraftMirrorEvent =
  /** Another tab wrote a NEWER entry for this key: show the banner, never overwrite the editor silently. */
  | { type: 'remote'; draft: StoredDraft }
  /** A wipe or the loss of the access token: this mirror no longer writes. */
  | { type: 'invalidated' }

export interface DraftMirror {
  /** Synchronous. False = NOT kept (over a cap, quota, no access token, or the session changed). */
  write: (text: string, base: string | null) => boolean
  read: () => StoredDraft | null
  /** Removes the entry when this tab wrote it or when it holds exactly `savedText`; true when removed. */
  clear: (savedText?: string) => boolean
  /** Registers the engine's flush for `flushAll`; returns the unregister function. */
  registerFlush: (flush: () => Promise<void> | void) => () => void
  subscribe: (listener: (event: DraftMirrorEvent) => void) => () => void
}

// ── Module state ────────────────────────────────────────────────────────────

let generation = 0
let lastSeq = 0
const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const flushers = new Set<() => Promise<void> | void>()
const listeners = new Set<{ key: string; generation: number; notify: (event: DraftMirrorEvent) => void }>()
let swept = false
let storageListening = false

/** Strictly increasing, roughly time-ordered across tabs. */
function nextSeq(): number {
  lastSeq = Math.max(Date.now(), lastSeq + 1)
  return lastSeq
}

function storageFor(kind: DraftKind): Storage | null {
  try {
    return SESSION_KINDS.has(kind) ? sessionStorage : localStorage
  } catch {
    return null
  }
}

function hasAccessToken(): boolean {
  try {
    return Boolean(localStorage.getItem('access_token'))
  } catch {
    return false
  }
}

const part = (value: string): string => encodeURIComponent(value)

function keyOf(scope: DraftScope): string {
  return `${DRAFT_KEY_PREFIX}${part(scope.tenant)}:${part(scope.user)}:${part(scope.team)}:${part(scope.entity)}:${part(scope.field)}`
}

interface RawEntry {
  v: 1
  text: string
  base: string | null
  at: number
  exp: number
  tab: string
  seq: number
  kind: DraftKind
  tenant: string
  user: string
}

function parseEntry(raw: string | null): RawEntry | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<RawEntry> | null
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.text !== 'string' ||
      !(parsed.base === null || typeof parsed.base === 'string') ||
      typeof parsed.at !== 'number' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.tab !== 'string' ||
      typeof parsed.seq !== 'number' ||
      typeof parsed.kind !== 'string' ||
      !KINDS.has(parsed.kind) ||
      typeof parsed.tenant !== 'string' ||
      typeof parsed.user !== 'string'
    ) {
      return null
    }
    return parsed as RawEntry
  } catch {
    return null
  }
}

function draftKeys(storage: Storage): string[] {
  const keys: string[] = []
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i)
    if (key && key.startsWith(DRAFT_KEY_PREFIX)) keys.push(key)
  }
  return keys
}

function removeKeys(storage: Storage, keys: string[]): void {
  for (const key of keys) {
    try {
      storage.removeItem(key)
    } catch {
      // Nothing to remove.
    }
  }
}

function toStored(entry: RawEntry): StoredDraft {
  return { text: entry.text, base: entry.base, savedAt: entry.at, tabId: entry.tab, seq: entry.seq }
}

/** Removes expired and malformed entries of both storages (once per page load, on the first mirror). */
export function sweepExpiredDrafts(now = Date.now()): void {
  for (const pick of [() => localStorage, () => sessionStorage]) {
    try {
      const storage = pick()
      const stale: string[] = []
      for (const key of draftKeys(storage)) {
        const entry = parseEntry(storage.getItem(key))
        if (!entry || entry.exp <= now) stale.push(key)
      }
      removeKeys(storage, stale)
    } catch {
      // Storage unavailable.
    }
  }
}

/** Makes room for `incoming` chars in the field's storage by evicting the oldest OTHER entries first. */
function fitsAfterEviction(storage: Storage, key: string, incoming: number): boolean {
  const others: { key: string; at: number; size: number }[] = []
  let total = 0
  for (const draftKey of draftKeys(storage)) {
    if (draftKey === key) continue
    const raw = storage.getItem(draftKey) ?? ''
    const entry = parseEntry(raw)
    const size = raw.length
    total += size
    others.push({ key: draftKey, at: entry?.at ?? 0, size })
  }
  if (total + incoming <= DRAFT_STORE_MAX_CHARS) return true
  others.sort((a, b) => a.at - b.at)
  for (const other of others) {
    removeKeys(storage, [other.key])
    total -= other.size
    if (total + incoming <= DRAFT_STORE_MAX_CHARS) return true
  }
  return false
}

function invalidateAll(): void {
  generation += 1
  for (const entry of [...listeners]) entry.notify({ type: 'invalidated' })
}

function onStorage(event: StorageEvent): void {
  // Another tab ended the session or moved to another team: this tab's mirrors stop writing and the engines'
  // kill-switch fires (a later keystroke must not re-create a plaintext entry of the old session or team).
  if ((event.key === 'access_token' && !event.newValue) || event.key === 'allye_current_team_id') {
    invalidateAll()
    return
  }
  if (!event.key || !event.key.startsWith(DRAFT_KEY_PREFIX) || !event.newValue) return
  const entry = parseEntry(event.newValue)
  if (!entry || entry.tab === TAB_ID) return
  for (const registered of [...listeners]) {
    if (registered.key === event.key && registered.generation === generation) {
      registered.notify({ type: 'remote', draft: toStored(entry) })
    }
  }
}

function ensureStorageListener(): void {
  if (storageListening || typeof window === 'undefined') return
  storageListening = true
  window.addEventListener('storage', onStorage)
}

// ── Mirror ──────────────────────────────────────────────────────────────────

export function makeDraftMirror(scope: DraftScope): DraftMirror {
  ensureStorageListener()
  if (!swept) {
    swept = true
    sweepExpiredDrafts()
  }
  const key = keyOf(scope)
  const born = generation
  const ttl = SESSION_KINDS.has(scope.kind) ? DRAFT_TTL_SESSION_MS : DRAFT_TTL_DURABLE_MS
  const live = () => born === generation

  const readEntry = (): RawEntry | null => {
    const storage = storageFor(scope.kind)
    if (!storage) return null
    try {
      const raw = storage.getItem(key)
      const entry = parseEntry(raw)
      if (!entry) {
        if (raw !== null) storage.removeItem(key) // malformed
        return null
      }
      if (entry.user !== scope.user || entry.tenant !== scope.tenant || entry.exp <= Date.now()) {
        storage.removeItem(key)
        return null
      }
      return entry
    } catch {
      return null
    }
  }

  return {
    write(text, base) {
      if (!live() || !hasAccessToken()) return false
      if (typeof text !== 'string' || text.length > DRAFT_FIELD_MAX_CHARS) return false
      const storage = storageFor(scope.kind)
      if (!storage) return false
      try {
        const now = Date.now()
        const seq = nextSeq()
        const existing = readEntry()
        // A write older than what another tab already stored is ignored (that tab's copy is the newer one).
        if (existing && existing.tab !== TAB_ID && existing.seq > seq) return true
        const entry: RawEntry = {
          v: 1,
          text,
          base,
          at: now,
          exp: now + ttl,
          tab: TAB_ID,
          seq,
          kind: scope.kind,
          tenant: scope.tenant,
          user: scope.user,
        }
        const serialized = JSON.stringify(entry)
        if (!fitsAfterEviction(storage, key, serialized.length)) return false
        storage.setItem(key, serialized)
        return true
      } catch {
        return false // quota exceeded or storage blocked
      }
    },
    read() {
      const entry = readEntry()
      return entry ? toStored(entry) : null
    },
    clear(savedText) {
      if (!live()) return false
      const entry = readEntry()
      if (!entry) return false
      if (entry.tab !== TAB_ID && !(savedText !== undefined && sameMarkdown(entry.text, savedText))) return false
      const storage = storageFor(scope.kind)
      try {
        storage?.removeItem(key)
        return true
      } catch {
        return false
      }
    },
    registerFlush(flush) {
      flushers.add(flush)
      return () => {
        flushers.delete(flush)
      }
    },
    subscribe(notify) {
      const registered = { key, generation: born, notify }
      listeners.add(registered)
      if (!live()) notify({ type: 'invalidated' })
      return () => {
        listeners.delete(registered)
      }
    },
  }
}

// ── Flush and wipe (auth context) ───────────────────────────────────────────

/** Number of registered engine flushes; the auth context skips its async path when it is 0. */
export function pendingFlushCount(): number {
  return flushers.size
}

/**
 * Asks every registered engine to flush (each with its captured old-session entity and team) and waits for
 * all of them, at most `timeoutMs`. Never rejects: a failing or slow flush is abandoned.
 */
export async function flushAll(timeoutMs = 2000): Promise<void> {
  const running = [...flushers].map(async (flush) => {
    try {
      await flush()
    } catch {
      // A failed flush leaves the text in its mirror; the wipe that follows is the user's choice.
    }
  })
  if (running.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  try {
    await Promise.race([Promise.all(running), timeout])
  } finally {
    clearTimeout(timer)
  }
}

function sweepKeys(match: (key: string) => boolean): void {
  for (const pick of [() => localStorage, () => sessionStorage]) {
    try {
      const storage = pick()
      const keys: string[] = []
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i)
        if (key && match(key)) keys.push(key)
      }
      removeKeys(storage, keys)
    } catch {
      // Storage unavailable.
    }
  }
}

/** User-initiated logout: removes every draft and the KB recovery mirror, and stops all mirrors writing. */
export function clearAll(): void {
  invalidateAll()
  sweepKeys((key) => key.startsWith(DRAFT_KEY_PREFIX) || KB_RECOVERY_PREFIXES.some((prefix) => key.startsWith(prefix)))
}

/** Team switch: removes the drafts of `team` (the OLD team) and stops all mirrors writing. */
export function clearForTeam(team: string): void {
  invalidateAll()
  const encoded = part(team)
  sweepKeys((key) => {
    if (!key.startsWith(DRAFT_KEY_PREFIX)) return false
    return key.slice(DRAFT_KEY_PREFIX.length).split(':')[2] === encoded
  })
}

/** Test seam: forgets the module state (flushers, listeners, sweep flag); not for production code. */
export function resetLocalDraftsForTests(): void {
  flushers.clear()
  listeners.clear()
  swept = false
  generation = 0
  lastSeq = 0
}
