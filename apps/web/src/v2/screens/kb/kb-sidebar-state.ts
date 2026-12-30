import { generatePath } from 'react-router-dom'
import { FOCUS_RING } from '@v2/ui/focus'
import { kbStrings } from '@/lib/kb-strings'
import { isForbiddenDrop, type KbDropMode } from '@/components/kb/kb-tree-utils'
import type { KbSpace, KbTreeNode } from '@/types/kb.types'

/** Row style shared by the favourites, recents and space rows. */
export const KB_ROW = `${FOCUS_RING} flex min-h-ay-32 items-center gap-ay-8 truncate rounded-ay-8 px-ay-8 text-ay-md text-ay-t2 hover:bg-ay-r hover:text-ay-t`
/** `KB_ROW` for a phone: 52 px minimum and a wrapping name instead of a cut. */
export const KB_ROW_TOUCH = `${FOCUS_RING} flex min-h-ay-52 items-center gap-ay-8 break-words rounded-ay-8 px-ay-8 text-ay-md text-ay-t2 hover:bg-ay-r hover:text-ay-t`

/** Space keys the API reserves for the company and the caller's personal space. */
export const KB_COMPANY_KEY = '_company'
export const KB_PERSONAL_KEY = '~me'

export interface KbSpaceEntry {
  key: string
  name: string
  kind: KbSpace['space_kind']
}

export interface KbSpaceEntries {
  company?: KbSpaceEntry
  projects: KbSpaceEntry[]
  personal: KbSpaceEntry
  /** Company, projects, personal: the switcher order. */
  all: KbSpaceEntry[]
}

const readable = (space: KbSpace) => space.capabilities?.read !== false

/**
 * Switcher entries of `GET /kb/spaces`: unreadable spaces are not listed (the same outcome as a missing
 * one); the personal space always exists in the UI (empty until its first page).
 */
export function buildKbSpaceEntries(spaces: readonly KbSpace[] | undefined): KbSpaceEntries {
  const list = spaces ?? []
  const company = list.find((s) => s.space_kind === 'company' && readable(s))
  const personal = list.find((s) => s.space_kind === 'personal')
  const projects: KbSpaceEntry[] = list
    .filter((s) => s.space_kind === 'project' && readable(s))
    .map((p) => ({ key: p.key, name: p.name || p.project_key || p.key, kind: 'project' }))
  const entries: KbSpaceEntries = {
    company: company ? { key: company.key || KB_COMPANY_KEY, name: kbStrings.sidebar.company, kind: 'company' } : undefined,
    projects,
    personal: { key: personal?.key || KB_PERSONAL_KEY, name: kbStrings.sidebar.personal, kind: 'personal' },
    all: [],
  }
  entries.all = [...(entries.company ? [entries.company] : []), ...projects, entries.personal]
  return entries
}

export type KbCurrentSpace =
  | { status: 'pending' }
  | { status: 'not-found' }
  | { status: 'ready'; key: string }

/**
 * The space the sidebar shows: the one asked for (open page's space, else `?space=`), else Personal.
 * A key that is not in the readable list is `not-found` (missing and unreadable are indistinguishable);
 * nothing is resolved until the list has answered, so no tree is fetched for a guess.
 */
export function resolveKbCurrentSpace(
  requested: string | null | undefined,
  entries: KbSpaceEntries,
  listLoaded: boolean,
): KbCurrentSpace {
  if (!requested) return { status: 'ready', key: entries.personal.key }
  if (!listLoaded) return { status: 'pending' }
  const found = entries.all.find((s) => s.key === requested)
  return found ? { status: 'ready', key: found.key } : { status: 'not-found' }
}

/** `/kb/trash/:spaceKey` for a space key (encoded by the router). */
export function kbTrashPath(spaceKey: string): string {
  return generatePath('/kb/trash/:spaceKey', { spaceKey })
}

/** `/kb?space=<key>`: the switcher link (the same form ProjectHeader uses). */
export function kbSpaceLink(spaceKey: string): { pathname: string; search: string } {
  return { pathname: '/kb', search: new URLSearchParams({ space: spaceKey }).toString() }
}

/** Whether dropping `dragId` `mode` `targetId` is allowed: never itself, never inside its own subtree. */
export function canDropKbNode(
  nodes: readonly KbTreeNode[],
  dragId: string,
  targetId: string,
  _mode: KbDropMode,
): boolean {
  const ids = new Set(nodes.map((n) => n.id))
  if (!ids.has(dragId) || !ids.has(targetId)) return false
  return !isForbiddenDrop(nodes as KbTreeNode[], dragId, targetId)
}

// ── Expansion persistence (per space, this device) ────────────────────────────────────────────────
// Under the `allye:kb:` prefix, so `clearKbLocalPrefs` removes it on logout.

const EXPANDED_PREFIX = 'allye:kb:expanded:'
const EXPANDED_LIMIT = 500

const expandedKey = (spaceKey: string) => EXPANDED_PREFIX + spaceKey

export function readKbExpanded(spaceKey: string): Set<string> {
  try {
    const raw = localStorage.getItem(expandedKey(spaceKey))
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((v): v is string => typeof v === 'string').slice(0, EXPANDED_LIMIT))
  } catch {
    return new Set()
  }
}

export function writeKbExpanded(spaceKey: string, expanded: ReadonlySet<string>): void {
  try {
    localStorage.setItem(expandedKey(spaceKey), JSON.stringify([...expanded].slice(-EXPANDED_LIMIT)))
  } catch {
    // Storage full or blocked: the expansion is simply not kept.
  }
}
