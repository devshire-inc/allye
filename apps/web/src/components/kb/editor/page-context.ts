/**
 * Page editor session of the knowledge base (ALY-44.3): the autosave state machine, the editor port,
 * the module-level store that lets slot components (header, title, menus) reach the open page's
 * editor through `useKbPageEditor()`, and the copy-link helpers.
 *
 * The state machine (`KbPageSession`) has no React or Tiptap dependency: it talks to the API through
 * `KbSessionApi` and to the editor through `KbEditorPort`, so it is tested with fake timers.
 *
 * Invariants (AC-01, AC-02, AC-13, BR-04):
 * - loading never marks dirty: the baseline is the editor's own serialization at attach time;
 * - one save in flight, later edits queue and are sent with the confirmed base;
 * - the base of a save is the last server-confirmed markdown and revision, nothing else;
 * - a stale or conflicting answer stops autosave until the user chooses; nothing is resent on its own.
 */

import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import type { Editor } from '@tiptap/react'
import { getEditorMarkdown } from '@/components/ui/markdown-editor-impl'
import { sameMarkdown } from '@/lib/markdown-normalize'
import { kbStrings } from '@/lib/kb-strings'
import { KB_PREFS_PREFIX } from '@/lib/kb-local-prefs'
import { kbAbsoluteUrl, toCanonicalSuffix } from '@/lib/kb-url'
import { atTheStop } from '@/lib/session-takeover'
import type { KbBlockConflictItem, KbConflictKind, KbPage, KbSavePageRequest, KbSaveOutcome } from '@/types/kb.types'

// ── Types ──────────────────────────────────────────────────────────────────

/** `failed`: the server rejected the save (not a conflict, not a network error); waits for the next edit. */
export type KbSaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'conflict' | 'offline' | 'failed' | 'read-only'

/** What the session needs from the editor; `createEditorPort` builds the Tiptap one. */
export interface KbEditorPort {
  /** The editor's serialization, or `null` when the editor is gone (never an empty string for that). */
  getMarkdown(): string | null
  /**
   * Replaces the document without emitting a change, keeping the selection where it was. `false`
   * means the editor refused it (the document is unchanged): the session must not treat it as applied.
   */
  applyMarkdown(markdown: string): boolean | void
  insertMarkdown(markdown: string): void
  focus(): void
  setEditable(editable: boolean): void
  /** Headings of the current document, in order. */
  headings(): Array<{ level: number; text: string }>
}

export interface KbSessionApi {
  updatePage(page: string, dto: KbSavePageRequest): Promise<KbSaveOutcome>
  getPage(page: string): Promise<KbPage>
  closeSession(page: string): void
  /** Unload-time save (keepalive fetch); resolves once settled: `true` only when the server accepted it. */
  updatePageKeepalive?(page: string, dto: KbSavePageRequest): Promise<boolean>
}

/** What the server now holds, for caches (TanStack Query) to mirror. */
export interface KbConfirmedPatch {
  revision: number
  version?: number
  updated_at?: string
  content_md?: string
  title?: string
}

export interface KbSessionHooks {
  onConfirmed?(patch: KbConfirmedPatch): void
  onMerged?(): void
  onError?(error: unknown): void
}

export type KbConflictView =
  | { kind: 'block'; local: string; current: string; revision: number; blocks: KbBlockConflictItem[] }
  | { kind: 'stale'; local: string; current: string; revision: number }

export interface KbSessionOptions {
  pageId: string
  page: { revision: number; title: string; content_md: string }
  canWrite: boolean
  /** Current user and tenant; without it nothing is mirrored to storage. */
  identity?: KbRecoveryIdentity | null
  api: KbSessionApi
  hooks?: KbSessionHooks
  /** Debounce of autosave; about 1.5 s (D-53). */
  debounceMs?: number
}

interface Sent {
  content?: string
  title?: string
}

export const KB_AUTOSAVE_DEBOUNCE_MS = 1500
const SAVED_LINGER_MS = 2500
const HIDDEN_CLOSE_MS = 60_000
const RETRY_BASE_MS = 3000
const RETRY_MAX_MS = 30_000

/** Network errors and server faults keep the text and retry; everything else is a real answer. */
function isTransient(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && (status === 0 || status === 408 || status === 429 || status >= 500)
}

// ── Recoverable text ───────────────────────────────────────────────────────

const KB_RECOVERY_PREFIX = `${KB_PREFS_PREFIX}recover:`
/** Larger texts are not mirrored (storage quota); the regular autosave is the only protection then. */
const KB_RECOVERY_MAX_CHARS = 400_000

/** Who the entry belongs to; an entry is only ever shown to the same user in the same tenant. */
export interface KbRecoveryIdentity {
  userId: string
  tenantId: string
}

export interface KbRecovery extends KbRecoveryIdentity {
  text: string
}

/**
 * Unsent local text that could not be saved or shown again (page left while in conflict, offline or
 * rejected) is kept for this browser session only (`sessionStorage`), keyed by page id and stamped with
 * the user and tenant, so reopening the page can offer it. Never logged; removed on a successful save of
 * the same text (or once the user has seen it), on dismissal and on logout (`clearKbLocalPrefs`).
 */
function saveKbRecovery(pageId: string, identity: KbRecoveryIdentity | null, text: string): void {
  if (!identity || text.length > KB_RECOVERY_MAX_CHARS) return
  const entry: KbRecovery = { ...identity, text }
  try {
    sessionStorage.setItem(`${KB_RECOVERY_PREFIX}${pageId}`, JSON.stringify(entry))
  } catch {
    // Storage full or blocked: the text is simply not kept.
  }
}

/** Whether a stored entry is well formed and of `userId`, in any of that person's tenants. */
function isKbRecoveryOf(entry: Partial<KbRecovery> | null, userId: string): entry is KbRecovery {
  return typeof entry?.text === 'string' && typeof entry.tenantId === 'string' && entry.userId === userId
}

/**
 * The entry of the current identity, else `null`. Another person's entry is deleted on sight; this person's
 * entry of another tenant stays as a draft of that tenant (ALY-331 AC-09).
 */
export function readKbRecovery(pageId: string, identity: KbRecoveryIdentity | null): KbRecovery | null {
  if (!identity) return null
  const key = `${KB_RECOVERY_PREFIX}${pageId}`
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<KbRecovery>
    if (!isKbRecoveryOf(parsed, identity.userId)) {
      sessionStorage.removeItem(key)
      return null
    }
    if (parsed.tenantId !== identity.tenantId) return null
    return { userId: parsed.userId, tenantId: parsed.tenantId, text: parsed.text }
  } catch {
    return null
  }
}

export function clearKbRecovery(pageId: string): void {
  try {
    sessionStorage.removeItem(`${KB_RECOVERY_PREFIX}${pageId}`)
  } catch {
    // Nothing to clear.
  }
}

/** Removes every recovery entry of another person than `identity`; those of this person's other tenants stay. */
export function purgeKbRecoveryOfOthers(identity: KbRecoveryIdentity | null): void {
  try {
    const stale: string[] = []
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i)
      if (!key || !key.startsWith(KB_RECOVERY_PREFIX)) continue
      try {
        const parsed = JSON.parse(sessionStorage.getItem(key) ?? '') as Partial<KbRecovery>
        if (!identity || !isKbRecoveryOf(parsed, identity.userId)) stale.push(key)
      } catch {
        stale.push(key)
      }
    }
    stale.forEach((key) => sessionStorage.removeItem(key))
  } catch {
    // Nothing to purge.
  }
}

// ── Block merge (pure) ─────────────────────────────────────────────────────

function splitBlocks(markdown: string): string[] {
  const blocks: string[] = []
  let current: string[] = []
  let fenced = false
  for (const line of markdown.split('\n')) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced
    if (!fenced && line.trim() === '') {
      if (current.length) blocks.push(current.join('\n'))
      current = []
    } else {
      current.push(line)
    }
  }
  if (current.length) blocks.push(current.join('\n'))
  return blocks
}

function joinBlocks(blocks: string[], trailingNewline: boolean): string {
  return blocks.join('\n\n') + (trailingNewline && blocks.length ? '\n' : '')
}

/**
 * Block identity for matching: line-end whitespace and surrounding blank lines are noise, leading
 * indentation is not (an indented code block is not the paragraph with the same words).
 */
function blockKey(block: string): string {
  const lines = block.replace(/^\n+|\n+$/g, '').split('\n')
  return lines
    .map((line, index) => {
      const last = index === lines.length - 1
      // A markdown hard break is two or more spaces before a newline INSIDE a paragraph: it is content.
      // Everything else at a line end (and anything at the end of the block) is noise.
      return line.replace(/[ \t]+$/, (trail) => (!last && /^ {2,}$/.test(trail) ? '  ' : ''))
    })
    .join('\n')
}

/** Largest alignment table (cells) the LCS is allowed to build; above it the middle is left unmatched. */
const LCS_MAX_CELLS = 2_250_000

/** Index pairs of the longest common subsequence of two block lists. */
function matchBlocks(a: string[], b: string[]): Array<[number, number]> {
  // Intern every key to an integer once: the inner loop compares numbers only.
  const ids = new Map<string, number>()
  const intern = (block: string) => {
    const key = blockKey(block)
    let id = ids.get(key)
    if (id === undefined) {
      id = ids.size
      ids.set(key, id)
    }
    return id
  }
  const ka = Uint32Array.from(a, intern)
  const kb = Uint32Array.from(b, intern)
  let start = 0
  while (start < ka.length && start < kb.length && ka[start] === kb[start]) start += 1
  let endA = ka.length
  let endB = kb.length
  while (endA > start && endB > start && ka[endA - 1] === kb[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  const matches: Array<[number, number]> = []
  for (let i = 0; i < start; i += 1) matches.push([i, i])
  const n = endA - start
  const m = endB - start
  // Pathological sizes: leave the middle unmatched (reported as changed regions, never merged wrongly).
  if (n > 0 && m > 0 && n * m <= LCS_MAX_CELLS) {
    const width = m + 1
    const table = new Uint16Array((n + 1) * width)
    // Uint16 would overflow past 65535 matches; the cap keeps n and m far below that.
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          ka[start + i] === kb[start + j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (ka[start + i] === kb[start + j]) {
        matches.push([start + i, start + j])
        i += 1
        j += 1
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1
      else j += 1
    }
  }
  for (let k = 0; k < a.length - endA; k += 1) matches.push([endA + k, endB + k])
  return matches
}

interface Hunk {
  start: number
  end: number
  repl: string[]
}

/** The changed regions of `other` against `base` (`[start, end)` of base replaced by `repl`). */
function hunksOf(base: string[], other: string[]): Hunk[] {
  const matches = matchBlocks(base, other)
  const hunks: Hunk[] = []
  let baseAt = 0
  let otherAt = 0
  for (const [bi, oi] of [...matches, [base.length, other.length] as [number, number]]) {
    if (bi > baseAt || oi > otherAt) {
      const repl = other.slice(otherAt, oi)
      if (bi - baseAt === repl.length) {
        // Same number of blocks on both sides: edits in place, aligned one to one, so a neighbour's
        // edit to one of them does not turn the whole region into a conflict.
        for (let k = 0; k < repl.length; k += 1) hunks.push({ start: baseAt + k, end: baseAt + k + 1, repl: [repl[k]] })
      } else {
        hunks.push({ start: baseAt, end: bi, repl })
      }
    }
    baseAt = bi + 1
    otherAt = oi + 1
  }
  return hunks
}

function overlaps(h: Hunk, start: number, end: number): boolean {
  return (h.start < end && start < h.end) || h.start === start
}

function applyHunks(base: string[], hunks: Hunk[], start: number, end: number): string[] {
  const out: string[] = []
  let at = start
  for (const h of hunks) {
    out.push(...base.slice(at, h.start), ...h.repl)
    at = h.end
  }
  out.push(...base.slice(at, end))
  return out
}

export interface KbMergeConflict {
  /** Index of the first base block of the region (insert position for `both_inserted`). */
  base_index: number
  mine: string | null
  theirs: string | null
  kind: KbConflictKind
}

export interface KbMerge3 {
  /** Document order: plain blocks and conflicts. */
  segments: Array<string | KbMergeConflict>
  conflicts: KbMergeConflict[]
  /** The text with every conflict resolved to "theirs". */
  merged: string
  trailingNewline: boolean
}

/**
 * Three-way merge over top-level Markdown blocks (blank-line separated, fences kept whole). Blocks are
 * matched by position in an LCS alignment with the base, never by substring. A region changed on both
 * sides to different text is a conflict; everything else is merged.
 */
export function mergeBlocks3(base: string, mine: string, theirs: string): KbMerge3 {
  const trailingNewline = theirs.endsWith('\n') || mine.endsWith('\n')
  const baseBlocks = splitBlocks(base)
  const mineBlocks = splitBlocks(mine)
  const theirsBlocks = splitBlocks(theirs)
  const mineHunks = hunksOf(baseBlocks, mineBlocks)
  const theirsHunks = hunksOf(baseBlocks, theirsBlocks)
  const segments: Array<string | KbMergeConflict> = []
  const conflicts: KbMergeConflict[] = []

  let at = 0
  let im = 0
  let it = 0
  while (im < mineHunks.length || it < theirsHunks.length) {
    const nextMine = mineHunks[im]
    const nextTheirs = theirsHunks[it]
    const first = nextMine && (!nextTheirs || nextMine.start <= nextTheirs.start) ? nextMine : nextTheirs
    const start = first.start
    let end = first.end
    const mineIn: Hunk[] = []
    const theirsIn: Hunk[] = []
    let grew = true
    while (grew) {
      grew = false
      const m = mineHunks[im]
      if (m && overlaps(m, start, end)) {
        mineIn.push(m)
        im += 1
        end = Math.max(end, m.end)
        grew = true
      }
      const t = theirsHunks[it]
      if (t && overlaps(t, start, end)) {
        theirsIn.push(t)
        it += 1
        end = Math.max(end, t.end)
        grew = true
      }
    }
    segments.push(...baseBlocks.slice(at, start))
    at = end
    if (theirsIn.length === 0) {
      segments.push(...applyHunks(baseBlocks, mineIn, start, end))
    } else if (mineIn.length === 0) {
      segments.push(...applyHunks(baseBlocks, theirsIn, start, end))
    } else {
      const mineSide = applyHunks(baseBlocks, mineIn, start, end)
      const theirsSide = applyHunks(baseBlocks, theirsIn, start, end)
      if (mineSide.map(blockKey).join('\n\n') === theirsSide.map(blockKey).join('\n\n')) {
        segments.push(...theirsSide)
      } else {
        const conflict: KbMergeConflict = {
          base_index: start,
          mine: mineSide.length ? mineSide.join('\n\n') : null,
          theirs: theirsSide.length ? theirsSide.join('\n\n') : null,
          kind:
            start === end ? 'both_inserted' : mineSide.length === 0 || theirsSide.length === 0 ? 'deleted_vs_edited' : 'both_changed',
        }
        conflicts.push(conflict)
        segments.push(conflict)
      }
    }
  }
  segments.push(...baseBlocks.slice(at))

  const merge: KbMerge3 = { segments, conflicts, merged: '', trailingNewline }
  // One side untouched: keep the other side's text verbatim (no re-flow of blank lines).
  if (mineHunks.length === 0) merge.merged = theirs
  else if (theirsHunks.length === 0) merge.merged = mine
  else merge.merged = renderMerge(merge, [])
  return merge
}

/** Renders a merge with the user's choice per conflict (default "theirs"); a removed block is omitted. */
export function renderMerge(merge: KbMerge3, choices: Array<'mine' | 'theirs'>): string {
  let conflictAt = 0
  const blocks: string[] = []
  for (const segment of merge.segments) {
    if (typeof segment === 'string') {
      blocks.push(segment)
      continue
    }
    const value = choices[conflictAt] === 'mine' ? segment.mine : segment.theirs
    conflictAt += 1
    if (value !== null) blocks.push(value)
  }
  return joinBlocks(blocks, merge.trailingNewline)
}

/**
 * Places the user's choices from a server conflict list onto `current` by whole block (never by
 * substring): used when the client merge sees no conflict but the server reported some. Without a
 * "mine" choice the text is returned unchanged.
 */
export function resolveConflictMarkdown(
  current: string,
  conflicts: KbBlockConflictItem[],
  choices: Array<'mine' | 'theirs'>,
): string {
  if (!choices.some((choice, index) => choice === 'mine' && conflicts[index])) return current
  const blocks = splitBlocks(current)
  const nearest = (text: string, around: number): number => {
    let best = -1
    blocks.forEach((block, index) => {
      if (blockKey(block) === text && (best < 0 || Math.abs(index - around) < Math.abs(best - around))) best = index
    })
    return best
  }
  conflicts.forEach((conflict, index) => {
    if (choices[index] !== 'mine') return
    const mine = conflict.mine === null ? null : blockKey(conflict.mine)
    const theirs = conflict.theirs === null ? null : blockKey(conflict.theirs)
    const at = theirs === null ? -1 : nearest(theirs, conflict.base_index)
    if (mine !== null && at >= 0) blocks[at] = mine
    else if (mine !== null) blocks.splice(Math.min(Math.max(conflict.base_index, 0), blocks.length), 0, mine)
    else if (at >= 0) blocks.splice(at, 1)
  })
  return joinBlocks(blocks, current.endsWith('\n'))
}

// ── The state machine ──────────────────────────────────────────────────────

export class KbPageSession {
  readonly pageId: string
  private readonly api: KbSessionApi
  private readonly hooks: KbSessionHooks
  private readonly debounceMs: number
  private canWrite: boolean

  private port: KbEditorPort | null = null
  /** Server-confirmed state: the base of the next save. */
  private baseRevision: number
  private baseMd: string
  private baseTitle: string
  /** The editor's own serialization of the confirmed content (the "not dirty" baseline). */
  private confirmedMd: string | null = null
  private localMd: string | null = null
  private pendingTitle: string | null = null

  private inflight: Promise<void> | null = null
  private flushWanted = false
  private offline = false
  private retryAttempt = 0
  private pendingMerge: Sent | null = null
  private savedFlash = false
  private conflict: KbConflictView | null = null
  private closed = false
  /** The server rejected the last save: nothing is re-sent until the user edits again. */
  private failed = false
  /** The last editor update was an empty document: only then may an empty text be saved over content. */
  private clearedByUser = false
  /** The user has seen the recovered-text panel: a later save may clear the entry. */
  private recoverySeen = false
  private readonly identity: KbRecoveryIdentity | null
  /** After dispose nothing is armed or sent (only the final `leave` drain). */
  private disposed = false
  /** Client merge behind the open block conflict (null when only the server's list is known). */
  private blockMerge: KbMerge3 | null = null
  /** Text the server-reported conflicts apply to when the client merge found none. */
  private blockSeed: string | null = null

  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private savedTimer: ReturnType<typeof setTimeout> | null = null
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null
  private listeners = new Set<() => void>()

  constructor(options: KbSessionOptions) {
    this.pageId = options.pageId
    this.api = options.api
    this.hooks = options.hooks ?? {}
    this.debounceMs = options.debounceMs ?? KB_AUTOSAVE_DEBOUNCE_MS
    this.canWrite = options.canWrite
    this.identity = options.identity ?? null
    this.baseRevision = options.page.revision
    this.baseMd = options.page.content_md
    this.baseTitle = options.page.title
  }

  // -- observation ---------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState = (): KbSaveState => {
    if (!this.canWrite) return 'read-only'
    if (this.conflict) return 'conflict'
    if (this.offline) return 'offline'
    if (this.inflight) return 'saving'
    if (this.failed) return 'failed'
    if (this.needsContent() || this.needsTitle()) return 'dirty'
    return this.savedFlash ? 'saved' : 'idle'
  }

  getConflict = (): KbConflictView | null => this.conflict

  private notify() {
    if (this.disposed) return
    this.listeners.forEach((listener) => listener())
  }

  private needsContent(): boolean {
    return this.localMd !== null && this.confirmedMd !== null && !sameMarkdown(this.localMd, this.confirmedMd)
  }

  private needsTitle(): boolean {
    return this.pendingTitle !== null && this.pendingTitle !== this.baseTitle
  }

  // -- editor wiring -------------------------------------------------------

  /** Called once the editor exists: its current serialization is the clean baseline (AC-01). */
  attach(port: KbEditorPort): void {
    this.port = port
    this.confirmedMd = port.getMarkdown()
    this.localMd = null
    this.notify()
  }

  /** An editor change. Only a text that differs from the confirmed baseline makes the page dirty. */
  edit(markdown: string): void {
    if (this.disposed || !this.canWrite || !this.port || this.confirmedMd === null) return
    this.localMd = markdown
    this.clearedByUser = markdown.trim() === ''
    this.closed = false
    this.failed = false
    this.clearSavedFlash()
    if (!this.conflict) this.reschedule()
    this.notify()
  }

  private reschedule() {
    this.clearTimer('debounceTimer')
    if (this.disposed || this.failed || this.offline || !(this.needsContent() || this.needsTitle())) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.inflight) this.flushWanted = true
      else void this.send()
    }, this.debounceMs)
  }

  saveTitle(title: string): void {
    if (this.disposed || !this.canWrite) return
    this.failed = false
    this.pendingTitle = title === this.baseTitle ? null : title
    this.clearSavedFlash()
    if (this.pendingTitle !== null && !this.conflict && !this.offline) {
      if (this.inflight) this.flushWanted = true
      else void this.send()
    }
    this.notify()
  }

  /** The recovered-text panel was shown (or copied/dismissed): the entry may go on the next save. */
  acknowledgeRecovery(): void {
    this.recoverySeen = true
  }

  /** Drops this page's recovery entry once it was seen, or when `text` is exactly what is now saved. */
  private settleRecovery(text: string | null): void {
    const entry = readKbRecovery(this.pageId, this.identity)
    if (!entry) return
    if (this.recoverySeen || (text !== null && sameMarkdown(entry.text, text))) clearKbRecovery(this.pageId)
  }

  /** Save now (Cmd/Ctrl+S): skips the debounce. */
  flushNow(): void {
    if (this.disposed || !this.canWrite || this.conflict) return
    this.failed = false
    this.clearTimer('debounceTimer')
    if (this.inflight) this.flushWanted = true
    else void this.send()
  }

  headings(): Array<{ level: number; text: string }> {
    return this.port?.headings() ?? []
  }

  insertMarkdown(markdown: string): void {
    this.port?.insertMarkdown(markdown)
  }

  focusBody(): void {
    this.port?.focus()
  }

  // -- saving --------------------------------------------------------------

  private buildDto(): { dto: KbSavePageRequest; sent: Sent } | null {
    const dto: KbSavePageRequest = { base_revision: this.baseRevision }
    const sent: Sent = {}
    // Defence in depth: an empty text never replaces content unless the user emptied the document
    // (reported by an editor update), never because a value went missing.
    const wipes =
      (this.localMd ?? '').trim() === '' &&
      (this.baseMd.trim() !== '' || (this.confirmedMd ?? '').trim() !== '') &&
      !this.clearedByUser
    if (this.needsContent() && !wipes) {
      dto.content_md = this.localMd as string
      dto.base_md = this.baseMd
      sent.content = dto.content_md
    }
    if (this.needsTitle()) {
      dto.title = this.pendingTitle as string
      dto.base_title = this.baseTitle
      sent.title = dto.title
    }
    return sent.content === undefined && sent.title === undefined ? null : { dto, sent }
  }

  /** Starts a save now unless one is in flight (it is then re-run when that one settles). */
  private send(force = false): Promise<void> {
    if (this.disposed && !force) return Promise.resolve()
    if (this.inflight) {
      this.flushWanted = true
      return this.inflight
    }
    if (!this.canWrite || this.conflict) return Promise.resolve()
    const built = this.buildDto()
    if (!built) {
      // Something to save but the guard refused it (an empty text over content): visible, not a stuck "Saving".
      if (this.needsContent() || this.needsTitle()) {
        this.failed = true
        this.notify()
      }
      return Promise.resolve()
    }
    this.clearTimer('debounceTimer')
    this.clearTimer('retryTimer')
    this.flushWanted = false
    const { dto, sent } = built
    this.start(async () => {
      let outcome: KbSaveOutcome
      try {
        outcome = await this.api.updatePage(this.pageId, dto)
      } catch (error) {
        this.handleFailure(error)
        return
      }
      await this.handleOutcome(outcome, sent)
    })
    this.notify()
    return this.inflight ?? Promise.resolve()
  }

  private start(work: () => Promise<void>) {
    this.inflight = (async () => {
      try {
        await work()
      } finally {
        this.inflight = null
      }
      this.afterSettle()
    })()
  }

  private afterSettle() {
    if (this.disposed) return
    if (!this.conflict && !this.offline) {
      if (!this.failed && (this.needsContent() || this.needsTitle())) {
        if (this.flushWanted) {
          this.flushWanted = false
          void this.send()
          return
        }
        if (!this.debounceTimer) this.reschedule()
      }
    }
    this.notify()
  }

  private async handleOutcome(outcome: KbSaveOutcome, sent: Sent): Promise<void> {
    switch (outcome.kind) {
      case 'saved': {
        const { result } = outcome
        this.baseRevision = result.revision
        // The API answers a save without content: the text we SENT is what the server holds now, so it
        // is the next `base_md` (and the editor's serialization of it the clean baseline).
        if (sent.content !== undefined) {
          this.baseMd = sent.content
          this.confirmedMd = sent.content
        }
        if (sent.title !== undefined) {
          this.baseTitle = sent.title
          if (this.pendingTitle === sent.title) this.pendingTitle = null
        }
        this.markOnline()
        this.hooks.onConfirmed?.({
          revision: result.revision,
          version: result.version,
          updated_at: result.updated_at,
          ...(sent.content !== undefined ? { content_md: sent.content } : {}),
          ...(sent.title !== undefined ? { title: sent.title } : {}),
        })
        if (!this.needsContent()) this.settleRecovery(sent.content ?? null)
        this.flashSaved()
        return
      }
      case 'merged':
        this.markOnline()
        await this.finishMerge(sent)
        return
      case 'conflict': {
        const body = outcome.conflict
        this.markOnline()
        // Seed from theirs (the server's current text) with every non-conflicting local change applied.
        // Mine is the LATEST local text (keystrokes typed during the send included).
        const mine = this.localMd ?? sent.content ?? this.port?.getMarkdown() ?? this.mergeBase()
        const merge = mergeBlocks3(this.mergeBase(), mine, body.content_md)
        this.blockMerge = merge.conflicts.length ? merge : null
        this.blockSeed = merge.merged
        this.enterConflict({
          kind: 'block',
          local: mine,
          current: body.content_md,
          revision: body.revision,
          // The panel lists true conflicts; the server's list only when the client sees none.
          blocks: merge.conflicts.length ? merge.conflicts : body.conflicts,
        })
        return
      }
      case 'stale': {
        const stale = outcome.stale
        this.markOnline()
        this.enterConflict({
          kind: 'stale',
          local: this.localMd ?? sent.content ?? this.port?.getMarkdown() ?? this.mergeBase(),
          current: stale.content_md,
          revision: stale.revision,
        })
      }
    }
  }

  /**
   * The text the local document descends from, in the editor's own serialization (so unedited blocks
   * compare equal even when the stored text is non-canonical).
   */
  private mergeBase(): string {
    return this.confirmedMd ?? this.baseMd
  }

  /** Merged save: the server merged my change into a newer revision; refetch it and take it as base. */
  private async finishMerge(sent: Sent): Promise<void> {
    let remote: KbPage
    try {
      remote = await this.api.getPage(this.pageId)
    } catch (error) {
      this.pendingMerge = sent
      this.handleFailure(error)
      return
    }
    this.pendingMerge = null
    // After unmount (or with a destroyed editor) the editor text is unknown: the last text the editor
    // reported through `edit()` stands in for it; a missing value is never read as an empty document.
    const live = this.disposed ? null : (this.port?.getMarkdown() ?? null)
    const current = live ?? this.localMd ?? this.confirmedMd
    const sentBase = sent.content ?? this.mergeBase()
    const untouched = current === null || sameMarkdown(current, sentBase)
    this.baseRevision = remote.revision
    this.baseMd = remote.content_md
    this.baseTitle = remote.title
    if (sent.title !== undefined && this.pendingTitle === sent.title) this.pendingTitle = null
    this.hooks.onConfirmed?.({
      revision: remote.revision,
      version: remote.version,
      updated_at: remote.updated_at,
      content_md: remote.content_md,
      title: remote.title,
    })
    if (!this.disposed) this.hooks.onMerged?.()

    if (live === null || !this.port) {
      // No live editor: adopt the base and never send a text we cannot vouch for.
      this.confirmedMd = remote.content_md
      if (untouched || current === null) {
        this.localMd = remote.content_md
        return
      }
      const merge = mergeBlocks3(sentBase, current, remote.content_md)
      if (merge.conflicts.length) {
        // Cannot ask the user any more: keep the text recoverable instead of dropping it silently.
        if (current.trim() !== '') saveKbRecovery(this.pageId, this.identity, current)
        this.localMd = remote.content_md
      } else {
        this.localMd = merge.merged
      }
      return
    }
    if (untouched) {
      // Nothing typed since the save: show the merged document, keeping the selection (never dirty).
      if (!this.applyToEditor(remote.content_md, remote.revision)) return
      this.confirmedMd = this.port.getMarkdown() ?? remote.content_md
      this.localMd = this.confirmedMd
      this.settleRecovery(this.confirmedMd)
      this.flashSaved()
      return
    }
    // Keystrokes arrived meanwhile: three-way merge (base = what I sent, mine = what is in the editor now,
    // theirs = what the server holds now). Sending my text against the new revision as-is would overwrite
    // the remote edits, so the merged text becomes the new local document and the remote text the base.
    const merge = mergeBlocks3(sentBase, live, remote.content_md)
    this.confirmedMd = remote.content_md
    if (merge.conflicts.length) {
      this.blockMerge = merge
      this.blockSeed = merge.merged
      this.localMd = live
      this.enterConflict({
        kind: 'block',
        local: live,
        current: remote.content_md,
        revision: remote.revision,
        blocks: merge.conflicts,
      })
      return
    }
    if (!this.applyToEditor(merge.merged, remote.revision)) return
    this.localMd = this.port.getMarkdown() ?? merge.merged
  }

  private handleFailure(error: unknown) {
    if (isTransient(error)) {
      this.offline = true
      this.retryAttempt += 1
      this.clearTimer('retryTimer')
      if (this.disposed) return
      const delay = Math.min(RETRY_BASE_MS * 2 ** (this.retryAttempt - 1), RETRY_MAX_MS)
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        this.retryNow()
      }, delay)
      return
    }
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'KB_FORBIDDEN') {
      this.canWrite = false
      this.port?.setEditable(false)
    } else {
      // A real answer ("no"): do not loop; the next user edit tries again.
      this.failed = true
    }
    if (!this.disposed) this.hooks.onError?.(error)
  }

  /** Retries what failed with the same base (a stale answer then ends in the conflict state). */
  retryNow(): void {
    if (this.disposed || !this.offline || this.inflight) return
    this.clearTimer('retryTimer')
    this.offline = false
    const merge = this.pendingMerge
    if (merge) {
      this.start(() => this.finishMerge(merge))
      this.notify()
      return
    }
    void this.send()
    this.notify()
  }

  private markOnline() {
    this.offline = false
    this.retryAttempt = 0
  }

  private flashSaved() {
    this.clearSavedFlash()
    if (this.disposed || this.needsContent() || this.needsTitle()) return
    this.savedFlash = true
    this.savedTimer = setTimeout(() => {
      this.savedTimer = null
      this.savedFlash = false
      this.notify()
    }, SAVED_LINGER_MS)
  }

  private clearSavedFlash() {
    this.savedFlash = false
    this.clearTimer('savedTimer')
  }

  // -- conflicts -----------------------------------------------------------

  private enterConflict(view: KbConflictView) {
    this.conflict = view
    this.clearTimer('debounceTimer')
    this.clearTimer('retryTimer')
    this.flushWanted = false
    this.port?.setEditable(false)
  }

  /**
   * Shows `text` in the editor. When the editor refuses it, the session does not pretend it was
   * applied: it enters the stale conflict (local text vs `text`) and nothing is saved over it.
   */
  private applyToEditor(text: string, revision: number): boolean {
    if (!this.port) return true
    if (this.port.applyMarkdown(text) !== false) return true
    this.enterConflict({ kind: 'stale', local: this.port.getMarkdown() ?? '', current: text, revision })
    return false
  }

  /** Adopts a server text as the base and shows it in the editor (selection kept), clean. */
  private adopt(content: string, revision: number) {
    this.baseRevision = revision
    this.baseMd = content
    this.applyToEditor(content, revision)
    this.confirmedMd = this.port?.getMarkdown() ?? content
    this.localMd = this.confirmedMd
    this.settleRecovery(content)
  }

  /**
   * Per-conflict choices (only true conflicts are listed). The resolution starts from the server's
   * current text with every non-conflicting local change applied, and is sent with the conflict body's
   * content as `base_md` and its revision as `base_revision` (AC-13).
   */
  async resolveBlocks(choices: Array<'mine' | 'theirs'>): Promise<void> {
    // The answer that opened the conflict may still be settling.
    if (this.inflight) await this.inflight
    const view = this.conflict
    if (!view || view.kind !== 'block') return
    const resolved = this.blockMerge
      ? renderMerge(this.blockMerge, choices)
      : resolveConflictMarkdown(this.blockSeed ?? view.current, view.blocks, choices)
    this.conflict = null
    this.blockMerge = null
    this.blockSeed = null
    this.port?.setEditable(true)
    if (sameMarkdown(resolved, view.current)) {
      this.adopt(view.current, view.revision)
      this.notify()
      return
    }
    this.baseRevision = view.revision
    this.baseMd = view.current
    this.confirmedMd = view.current
    if (this.port) this.applyToEditor(resolved, view.revision)
    this.localMd = this.port?.getMarkdown() ?? resolved
    // The user's explicit choice may leave an empty document; that is then deliberate.
    this.clearedByUser = resolved.trim() === ''
    this.failed = false
    this.notify()
    await this.send()
  }

  /** The user's explicit choice after a stale revision: take the current text or replace it with mine. */
  async resolveStale(choice: 'current' | 'mine'): Promise<void> {
    // The answer that opened the conflict may still be settling.
    if (this.inflight) await this.inflight
    const view = this.conflict
    if (!view || view.kind !== 'stale') return
    this.conflict = null
    this.port?.setEditable(true)
    if (choice === 'current') {
      this.adopt(view.current, view.revision)
      this.notify()
      return
    }
    this.baseRevision = view.revision
    this.baseMd = view.current
    this.confirmedMd = view.current
    this.clearedByUser = (this.localMd ?? '').trim() === ''
    this.failed = false
    this.notify()
    await this.send()
  }

  /** A newer server copy arrived (cache refresh): shown only while the page is clean. */
  adoptRemote(remote: { revision: number; content_md: string; title: string }): void {
    if (this.disposed || !this.port || this.inflight || this.conflict || this.offline) return
    if (remote.revision <= this.baseRevision || this.needsContent() || this.needsTitle()) return
    this.adopt(remote.content_md, remote.revision)
    this.baseTitle = remote.title
    this.notify()
  }

  // -- session close -------------------------------------------------------

  /**
   * Flushes what is pending and closes the editing session (keepalive fetch), always AFTER any save
   * in flight (D-53). Idempotent until the next edit.
   *
   * `unloading` (pagehide/unload): the page is going away, so nothing is awaited. Dirty text goes out at
   * once as a keepalive PUT (the save in flight may carry the same text: the server merges identical
   * changes against the same base), then the session close, in that order. Limits: keepalive bodies
   * are capped (60 KB, larger text is skipped and only the regular autosave could have saved it), no
   * outcome can be read, and an access token that expired cannot be refreshed in this path.
   */
  async leave(options: { unloading?: boolean } = {}): Promise<void> {
    if (!this.canWrite || this.closed) return
    this.closed = true
    this.clearTimer('hiddenTimer')
    if (options.unloading) {
      const wrote = this.keepRecoverable()
      const close = () => this.api.closeSession(this.pageId)
      if (!this.conflict && !this.failed && this.api.updatePageKeepalive && (this.needsContent() || this.needsTitle())) {
        const built = this.buildDto()
        if (built) {
          // Close after the PUT settles (ordering); if the page dies first the server's sweeper closes it.
          // Accepted by the server: the text is saved, so its recovery entry (written above) goes.
          void this.api.updatePageKeepalive(this.pageId, built.dto).then((accepted) => {
            if (accepted && wrote) clearKbRecovery(this.pageId)
            close()
          }, close)
          return
        }
      }
      close()
      return
    }
    // Another person's sign-in can take the tab over before the last save ends (ALY-316)
    const release = atTheStop(() => this.keepRecoverable())
    for (let round = 0; round < 4; round += 1) {
      if (this.inflight) {
        await this.inflight
        continue
      }
      if (!this.conflict && !this.offline && !this.failed && (this.needsContent() || this.needsTitle())) {
        void this.send(true)
        continue
      }
      break
    }
    release()
    this.keepRecoverable()
    this.api.closeSession(this.pageId)
  }

  /** Text that is still unsent when the page is left stays recoverable (see `saveKbRecovery`). */
  private keepRecoverable(): boolean {
    if (this.identity && this.localMd !== null && this.localMd.trim() !== '' && this.needsContent()) {
      saveKbRecovery(this.pageId, this.identity, this.localMd)
      return true
    }
    return false
  }

  /**
   * Route leave is the owner's job (`leave`); this wires pagehide, unload, `pageshow`, `online` and the
   * hidden-tab timer. A brief tab switch never closes (60 s hidden does). Returns the unbind.
   */
  bindLifecycle(win: Window, doc: Document): () => void {
    const onLeave = () => void this.leave({ unloading: true })
    const onShow = (event: Event) => {
      // Restored from the back/forward cache: the session was closed on pagehide and must close again.
      if ((event as PageTransitionEvent).persisted) this.closed = false
    }
    const onVisibility = () => {
      this.clearTimer('hiddenTimer')
      if (doc.visibilityState !== 'hidden') return
      // Hidden: push pending edits out now, close the session only if it stays hidden.
      if (!this.conflict && !this.offline && !this.inflight && (this.needsContent() || this.needsTitle())) {
        void this.send()
      }
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null
        void this.leave()
      }, HIDDEN_CLOSE_MS)
    }
    const onOnline = () => this.retryNow()
    win.addEventListener('pagehide', onLeave)
    win.addEventListener('unload', onLeave)
    win.addEventListener('pageshow', onShow)
    win.addEventListener('online', onOnline)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      win.removeEventListener('pagehide', onLeave)
      win.removeEventListener('unload', onLeave)
      win.removeEventListener('pageshow', onShow)
      win.removeEventListener('online', onOnline)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }

  /** Arms and sends nothing from now on (the owner's final `leave` may still drain). */
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    for (const timer of ['debounceTimer', 'retryTimer', 'savedTimer', 'hiddenTimer'] as const) this.clearTimer(timer)
  }

  private clearTimer(name: 'debounceTimer' | 'retryTimer' | 'savedTimer' | 'hiddenTimer') {
    const timer = this[name]
    if (timer !== null) clearTimeout(timer)
    this[name] = null
  }
}

// ── Tiptap port ────────────────────────────────────────────────────────────

type DocLike = { content: { size: number }; textBetween(from: number, to: number, blockSeparator?: string): string }

function textOffset(doc: DocLike, pos: number): number {
  return doc.textBetween(0, Math.min(pos, doc.content.size), '\n').length
}

function posAtTextOffset(doc: DocLike, offset: number): number {
  let lo = 0
  let hi = doc.content.size
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (textOffset(doc, mid) >= offset) hi = mid
    else lo = mid + 1
  }
  return lo
}

export function createEditorPort(editor: Editor): KbEditorPort {
  return {
    getMarkdown: () => (editor.isDestroyed ? null : getEditorMarkdown(editor)),
    applyMarkdown(markdown) {
      if (editor.isDestroyed) return
      const { from, to } = editor.state.selection
      const fromOffset = textOffset(editor.state.doc, from)
      const toOffset = textOffset(editor.state.doc, to)
      // A transaction a plugin refuses (filterTransaction) never reaches the 'transaction' event; that
      // is the only signal of refusal. The text is never compared: a non-canonical but parse-equal
      // remote text is applied normally.
      let applied = false
      const onTransaction = ({ transaction }: { transaction: { getMeta: (key: string) => unknown } }) => {
        if (transaction.getMeta('kbReplaceDocument')) applied = true
      }
      editor.on('transaction', onTransaction)
      try {
        // A remote document is not the user's edit: no undo step (Ctrl+Z must not resurrect pre-merge text).
        // `kbReplaceDocument` marks it as the editor's own whole-document replacement: the structural
        // guards of the KB editor never refuse text the parser itself produced.
        editor
          .chain()
          .setMeta('addToHistory', false)
          .setMeta('kbReplaceDocument', true)
          .setContent(markdown, { emitUpdate: false, contentType: 'markdown' })
          .run()
      } finally {
        editor.off('transaction', onTransaction)
      }
      if (!applied) return false
      try {
        const doc = editor.state.doc
        editor.commands.setTextSelection({ from: posAtTextOffset(doc, fromOffset), to: posAtTextOffset(doc, toOffset) })
      } catch {
        // The selection falls back to the start of the document.
      }
      return true
    },
    insertMarkdown(markdown) {
      if (!editor.isDestroyed) editor.chain().focus().insertContent(markdown, { contentType: 'markdown' }).run()
    },
    focus() {
      if (!editor.isDestroyed) editor.commands.focus('end')
    },
    setEditable(editable) {
      if (!editor.isDestroyed) editor.setEditable(editable)
    },
    headings() {
      if (editor.isDestroyed) return []
      const found: Array<{ level: number; text: string }> = []
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'heading') found.push({ level: Number(node.attrs.level) || 1, text: node.textContent })
      })
      return found
    },
  }
}

// ── Store and hook ─────────────────────────────────────────────────────────

export interface KbPageEditorApi {
  saveState: KbSaveState
  conflict: KbConflictView | null
  insertMarkdown(markdown: string): void
  focusBody(): void
  /** Renames the page through the same single-flight queue (sends `base_title`). */
  saveTitle(title: string): void
}

let active: KbPageSession | null = null
let unsubscribeActive: (() => void) | null = null
const storeListeners = new Set<() => void>()

const actions = {
  insertMarkdown: (markdown: string) => active?.insertMarkdown(markdown),
  focusBody: () => active?.focusBody(),
  saveTitle: (title: string) => active?.saveTitle(title),
}

function buildSnapshot(): KbPageEditorApi {
  return {
    saveState: active ? active.getState() : 'idle',
    conflict: active ? active.getConflict() : null,
    ...actions,
  }
}

let snapshot: KbPageEditorApi = buildSnapshot()

function publish() {
  const next = buildSnapshot()
  if (next.saveState === snapshot.saveState && next.conflict === snapshot.conflict) return
  snapshot = next
  storeListeners.forEach((listener) => listener())
}

/** Publishes (or, with `null`, retires) the open page's session. Only the owner may retire it. */
export function setActiveKbSession(session: KbPageSession | null, owner?: KbPageSession): void {
  if (session === null && owner && active !== owner) return
  unsubscribeActive?.()
  active = session
  unsubscribeActive = session ? session.subscribe(publish) : null
  publish()
}

export function getActiveKbSession(): KbPageSession | null {
  return active
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

/** `{ insertMarkdown, focusBody, saveTitle, saveState }` of the open page (contract 6). */
export function useKbPageEditor(): KbPageEditorApi {
  return useSyncExternalStore(subscribeStore, () => snapshot, () => snapshot)
}

// ── Copy link (AC-23) ──────────────────────────────────────────────────────

/** GitHub-style heading fragment, the one used for "Copy link" on a heading. */
export function kbHeadingFragment(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Fragments of a list of heading texts in document order; repeats get `-1`, `-2`… (GitHub style). */
export function kbHeadingSlugs(texts: string[]): string[] {
  const seen = new Map<string, number>()
  return texts.map((text) => {
    const slug = kbHeadingFragment(text) || 'section'
    const count = seen.get(slug) ?? 0
    seen.set(slug, count + 1)
    return count === 0 ? slug : `${slug}-${count}`
  })
}

/**
 * Copies the canonical absolute URL (plus `#fragment`) and confirms with a notice. Only an in-app
 * `/kb/...` path is accepted (the API's `url_path`); anything else fails with the same notice.
 */
export async function copyKbLink(urlPath: string, fragment?: string): Promise<boolean> {
  const canonical = toCanonicalSuffix(urlPath)
  if (!canonical) {
    toast.error(kbStrings.editor.linkCopyFailed)
    return false
  }
  const url = kbAbsoluteUrl(canonical) + (fragment ? `#${encodeURIComponent(fragment)}` : '')
  try {
    await navigator.clipboard.writeText(url)
    toast.success(kbStrings.editor.linkCopied)
    return true
  } catch {
    toast.error(kbStrings.editor.linkCopyFailed)
    return false
  }
}
