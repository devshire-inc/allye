import { kbHeadingSlugs } from '@/components/kb/editor/page-context'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { extractShortId } from '@/lib/kb-url'
import type { KbSearchHit, KbSearchMode, KbSearchQuery, KbSpace, KbTreeNode } from '@/types/kb.types'

/**
 * Pure helpers of the v2 KB search page (ALY-73.8). Behavior re-created from v1 `kb-search-utils`
 * (not importable by lint): same term extraction, highlight split, fragment and ordering. No React.
 */

export const KB_SEARCH_MAX_QUERY = 500
export const KB_SEARCH_LIMIT = 20

/** Retrieval modes that are NOT full-text only (v1 parity). */
const KB_HYBRID_MODES: readonly string[] = ['hybrid', 'semantic']

const OPERATORS = new Set(['or', 'and', 'not'])

/** Terms of a query: quotes and a leading `-` removed, operators dropped, deduplicated, lowercase. */
export function searchTerms(query: string): string[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((raw) => raw.replace(/^-+/, '').replace(/["']/g, '').trim())
    .filter((term) => term.length > 0 && !OPERATORS.has(term))
  return [...new Set(terms)]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export interface HighlightSegment {
  text: string
  match: boolean
}

/** Splits plain text into matching and non-matching segments (case-insensitive, terms regex-escaped). */
export function highlightSegments(text: string, terms: string[]): HighlightSegment[] {
  const usable = terms.filter((term) => term.length > 0)
  if (!text || usable.length === 0) return [{ text, match: false }]
  const pattern = new RegExp(`(${[...usable].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})`, 'gi')
  const segments: HighlightSegment[] = []
  let last = 0
  for (const found of text.matchAll(pattern)) {
    const index = found.index ?? 0
    if (found[0].length === 0) continue
    if (index > last) segments.push({ text: text.slice(last, index), match: false })
    segments.push({ text: found[0], match: true })
    last = index + found[0].length
  }
  if (last < text.length) segments.push({ text: text.slice(last), match: false })
  return segments.length > 0 ? segments : [{ text, match: false }]
}

/** Slug of the LAST heading of `heading_path`; null when not derivable (v1 `hitFragment`). */
export function hitFragment(headingPath: unknown): string | null {
  if (!Array.isArray(headingPath) || headingPath.length === 0) return null
  const last = headingPath[headingPath.length - 1]
  if (typeof last !== 'string' || last.trim() === '') return null
  const slug = kbHeadingSlugs([last])[0]
  return slug && slug !== 'section' ? slug : null
}

export interface KbHitTarget {
  pathname: string
  /** `#slug` or empty. */
  hash: string
}

/** Router target of a hit: `url_path` through `safeKbPath` plus the section fragment; null when unsafe. */
export function hitTarget(hit: Pick<KbSearchHit, 'url_path' | 'heading_path'>): KbHitTarget | null {
  const pathname = safeKbPath(hit.url_path)
  if (!pathname) return null
  const fragment = hitFragment(hit.heading_path)
  return { pathname, hash: fragment ? `#${encodeURIComponent(fragment)}` : '' }
}

/** True when some hit is not hybrid (the API answered in full-text only mode). */
export function isFullTextOnly(hits: Pick<KbSearchHit, 'mode'>[]): boolean {
  return hits.some((hit) => !KB_HYBRID_MODES.includes(hit.mode as KbSearchMode as string))
}

/** Rate limit answer (`KB_LIMIT_EXCEEDED` or HTTP 429). */
export function isRateLimited(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, status } = error as { code?: unknown; status?: unknown }
  return code === 'KB_LIMIT_EXCEEDED' || status === 429
}

/** Denied or unknown answers (403/404, KB_FORBIDDEN/KB_NOT_FOUND): shown as no results, never as a reason. */
export function isNonRevealing(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, status } = error as { code?: unknown; status?: unknown }
  return code === 'KB_FORBIDDEN' || code === 'KB_NOT_FOUND' || status === 403 || status === 404
}

/** The query of `?q=` bounded to the API limit. */
export function boundQuery(raw: string | null): string {
  return (raw ?? '').slice(0, KB_SEARCH_MAX_QUERY)
}

// ---------------------------------------------------------------------------------------------
// Search tokens and scope (ALY-160.6, BR-05, AC-08, AC-09). Pure, linear, no regex over user text.
// ---------------------------------------------------------------------------------------------

export interface KbSpaceToken {
  /** The space's URL key (what `space` takes). */
  key: string
  id: string
}

export interface KbUnderToken {
  shortId: string
  title: string
}

export type KbSearchTokenError = 'no-space' | 'no-page'

export interface KbParsedSearchInput {
  /** Free text left after the tokens, whitespace collapsed, bounded to 500. */
  query: string
  space?: KbSpaceToken
  under?: KbUnderToken
  /** A typed token matched nothing: the UI shows an inline message and sends no request. `no-space` wins. */
  error?: KbSearchTokenError
}

export interface KbSearchTokenContext {
  /** Readable spaces. */
  spaces: readonly Pick<KbSpace, 'key' | 'id'>[]
  /** Loaded tree nodes of the scoped space (the caller passes the `in:` space's tree when it has one). */
  treeNodes: readonly Pick<KbTreeNode, 'short_id' | 'title'>[]
}

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const isSpace = (char: string): boolean => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v'

/**
 * Title lookup for `under:`: exact match (case and accent insensitive) first, then a prefix match. Deterministic
 * rule: more than one candidate at the winning step is AMBIGUOUS and counts as no match (never "pick the first").
 */
function resolveTitle(nodes: KbSearchTokenContext['treeNodes'], text: string): KbUnderToken | undefined {
  const needle = fold(text.trim())
  if (!needle) return undefined
  const exact: KbUnderToken[] = []
  const prefix: KbUnderToken[] = []
  for (const row of nodes) {
    const title = fold(row.title)
    if (title === needle) exact.push({ shortId: row.short_id, title: row.title })
    else if (title.startsWith(needle)) prefix.push({ shortId: row.short_id, title: row.title })
  }
  const pool = exact.length > 0 ? exact : prefix
  return pool.length === 1 ? pool[0] : undefined
}

/**
 * Splits the search field text into `in:KEY` / `under:title` tokens and free text. `under:` takes one word or a
 * double-quoted title. The first token of each kind counts, later ones are dropped. A token must start a word.
 */
export function parseSearchInput(raw: string, ctx: KbSearchTokenContext): KbParsedSearchInput {
  const words: string[] = []
  let spaceText: string | undefined
  let underText: string | undefined
  const n = raw.length
  let i = 0
  while (i < n) {
    if (isSpace(raw[i])) {
      i += 1
      continue
    }
    const lower = raw.slice(i, i + 6).toLowerCase()
    const isIn = lower.startsWith('in:')
    const isUnder = lower === 'under:'
    let j = i + (isIn ? 3 : isUnder ? 6 : 0)
    let value = ''
    if (isUnder && raw[j] === '"') {
      const close = raw.indexOf('"', j + 1)
      if (close !== -1) {
        value = raw.slice(j + 1, close)
        j = close + 1
        // keep consuming a glued tail so `under:"a"b` is one token
        while (j < n && !isSpace(raw[j])) j += 1
      } else {
        j += 1
      }
    }
    if (!value || !(isUnder && raw[i + 6] === '"')) {
      const start = j
      while (j < n && !isSpace(raw[j])) j += 1
      if (isIn || isUnder) value = raw.slice(start, j)
      else value = raw.slice(i, j)
    }
    if (isIn) spaceText ??= value
    else if (isUnder) underText ??= value
    else words.push(value)
    i = j
  }

  const out: KbParsedSearchInput = { query: boundQuery(words.join(' ')) }
  let error: KbSearchTokenError | undefined
  if (spaceText !== undefined) {
    const wanted = spaceText.toLowerCase()
    const found = wanted ? ctx.spaces.find((row) => row.key.toLowerCase() === wanted) : undefined
    if (found) out.space = { key: found.key, id: found.id }
    else error = 'no-space'
  }
  if (underText !== undefined) {
    const found = resolveTitle(ctx.treeNodes, underText)
    if (found) out.under = found
    else error ??= 'no-page'
  }
  if (error) out.error = error
  return out
}

export interface KbSearchRequestInput {
  query: string
  spaceKey?: string
  underShortId?: string
}

/** Exactly the existing parameters (D-04): `q`, `space`, `under_page`, `include_personal=true`, `limit=20`. */
export function buildSearchParams(input: KbSearchRequestInput): KbSearchQuery {
  const params: KbSearchQuery = { q: input.query, include_personal: true, limit: KB_SEARCH_LIMIT }
  if (input.spaceKey) params.space = input.spaceKey
  if (input.underShortId) params.under_page = input.underShortId
  return params
}

/**
 * The URL `under` against the loaded tree of the given space: a page that is not in that tree (foreign, unknown,
 * malformed) is ignored (undefined). Returns the short id with the page title for the token.
 */
export function resolveUnderParam(
  under: string | undefined | null,
  treeNodes: KbSearchTokenContext['treeNodes'],
): KbUnderToken | undefined {
  if (!under || extractShortId(under) !== under) return undefined
  const row = treeNodes.find((item) => item.short_id === under)
  return row ? { shortId: row.short_id, title: row.title } : undefined
}

export type KbSearchScopeLevel = 'folder' | 'space' | 'all'

export interface KbSearchScope {
  space?: string
  under?: KbUnderToken
}

export interface KbWiderScope {
  level: Exclude<KbSearchScopeLevel, 'folder'>
  scope: KbSearchScope
}

/** Pills of BR-05: the scopes wider than the current one (this folder, this space, all spaces), nearest first. */
export function widerScopes(scope: KbSearchScope): KbWiderScope[] {
  const steps: KbWiderScope[] = []
  if (scope.under && scope.space) steps.push({ level: 'space', scope: { space: scope.space } })
  if (scope.under || scope.space) steps.push({ level: 'all', scope: {} })
  return steps
}
