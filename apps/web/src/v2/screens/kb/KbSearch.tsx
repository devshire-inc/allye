import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PixelIcon } from '@v2/assets'
import { Button, EmptyState, ErrorState, Input, MonoTitle, Pill, Skeleton, Switch } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { useOptionalAuth } from '@/contexts/auth.context'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { useKbSpaces } from '@/hooks/use-kb'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { scopeEnabled, withActiveTeam } from '@/lib/team-scope'
import { kbService } from '@/services/kb.service'
import type { KbSearchHit } from '@/types/kb.types'
import type { KbSearchProps } from './KbGroupRouter'
import { kbHomeStrings } from './kb-home-state'
import { parseKbSearchParams } from './kb-location'
import { useKbPaneState } from './kb-pane-state'
import { useKbTreeData } from './kb-queries'
import {
  KB_SEARCH_MAX_QUERY,
  boundQuery,
  buildSearchParams,
  highlightSegments,
  hitTarget,
  isFullTextOnly,
  isNonRevealing,
  parseSearchInput,
  resolveUnderParam,
  searchTerms,
  widerScopes,
  type KbSearchScopeLevel,
  type KbSearchTokenError,
} from './kb-search-state'

const t = kbStrings.search
const ts = kbHomeStrings.search
const ICON = 16
const EMPTY_ICON = 40
const HIT_LINK = 'data-kb-hit-link'
const HIT_NEW_TAB = 'data-kb-hit-new-tab'

/** Plain text with the matching terms in `<mark>`: React text nodes only, the text is never parsed as HTML. */
function Highlight({ text, terms }: { text: string; terms: string[] }) {
  return (
    <>
      {highlightSegments(text, terms).map((segment, index) =>
        segment.match ? (
          <mark key={index} className="rounded-ay-4 bg-ay-r px-ay-2 text-ay-a">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  )
}

function spaceLabel(hit: Pick<KbSearchHit, 'space_kind' | 'space_key'>): string {
  if (hit.space_kind === 'personal') return t.private
  if (hit.space_kind === 'company') return t.company
  return hit.space_key
}

function Hit({ hit, terms }: { hit: KbSearchHit; terms: string[] }) {
  const target = hitTarget(hit)
  const title = hit.title || t.untitled
  const label = spaceLabel(hit)
  return (
    <li
      data-kb-hit
      className="flex flex-col gap-ay-4 rounded-ay-12 border border-ay-b bg-ay-p px-ay-16 py-ay-12 focus-within:border-ay-a hover:bg-ay-r"
    >
      <div className="flex flex-wrap items-center gap-ay-8">
        {target ? (
          <Link
            {...{ [HIT_LINK]: '' }}
            to={target}
            className={cn(FOCUS_RING, 'rounded-ay-4 font-mono text-ay-base font-medium text-ay-t hover:underline')}
          >
            <Highlight text={title} terms={terms} />
          </Link>
        ) : (
          <span title={t.unavailable} className="font-mono text-ay-base font-medium text-ay-m">
            {title}
          </span>
        )}
        <Pill size="sm" aria-label={t.spaceChip(label)} data-space-kind={hit.space_kind}>
          {label}
        </Pill>
        {hit.stale ? <span className="text-ay-xs text-ay-m">{t.stale}</span> : null}
        {target ? (
          <Link
            {...{ [HIT_NEW_TAB]: '' }}
            to={target}
            target="_blank"
            rel="noopener noreferrer"
            tabIndex={-1}
            aria-label={`${kbStrings.search.hintNewTab}: ${title}`}
            className={cn(FOCUS_RING, 'ml-auto rounded-ay-4 text-ay-m hover:text-ay-t')}
          >
            <PixelIcon name="externallink" size={ICON} />
          </Link>
        ) : null}
      </div>
      {hit.breadcrumb ? <p className="m-ay-0 truncate text-ay-xs text-ay-m">{hit.breadcrumb}</p> : null}
      {hit.snippet ? (
        <p className="m-ay-0 text-ay-md text-ay-t2">
          <Highlight text={hit.snippet} terms={terms} />
        </p>
      ) : null}
    </li>
  )
}

function SearchLoading() {
  return (
    <div role="status" aria-label={t.searching} className="flex flex-col gap-ay-8">
      <Skeleton shape="block" />
      <Skeleton shape="block" />
      <Skeleton shape="block" />
    </div>
  )
}

interface SearchUrlState {
  q: string
  space?: string | null
  under?: string
  personal: boolean
}

/** The `/kb/search` query string: `q`, `space`, `under` (only with a space) and `personal=0` when switched off. */
function searchUrl({ q, space, under, personal }: SearchUrlState): URLSearchParams {
  const next = new URLSearchParams()
  if (q) next.set('q', q)
  if (space) next.set('space', space)
  if (space && under) next.set('under', under)
  if (!personal) next.set('personal', '0')
  return next
}

const SCOPE_LABEL: Record<KbSearchScopeLevel, string> = {
  folder: ts.scopeFolder,
  space: ts.scopeSpace,
  all: ts.scopeAll,
}

/** v2 screen of `/kb/search?q=&space=&under=` (ALY-73.8): same request, params and mapping as v1's `KbSearchResults`. */
/** The `?space=` the router passes is read again from the URL (`space` token), so the prop is not used. */
export function KbSearch(_props: KbSearchProps) {
  const [params, setParams] = useSearchParams()
  const url = parseKbSearchParams(params.toString())
  const q = boundQuery(url.q)
  const spaceKey = url.space
  const personal = params.get('personal') !== '0'
  const pane = useKbPaneState()
  const queryClient = useQueryClient()
  const trimmed = q.trim()
  const [draft, setDraft] = useState(q)
  // The readable spaces are read only once the field mentions `in:` (the search page needs no space list otherwise).
  const spaceList = useKbSpaces({ enabled: draft.toLowerCase().includes('in:') })
  // The address bar (back/forward, links) is the source of truth for the query.
  useEffect(() => setDraft(q), [q])

  const auth = useOptionalAuth()
  const scope = useMemo(
    () => ({ tenant: auth?.tenant?.id ?? null, user: auth?.user?.id ?? null }),
    [auth?.tenant?.id, auth?.user?.id],
  )
  // The team of the team-scope store (ALY-156 AC-06) goes in the request, so also in the key; no
  // request while it is pending. No previous data is kept: another team's hits never show while loading.
  const teamScope = useTeamScope()
  // `under` is untrusted: it counts only when the page is in the loaded tree of the searched space. The request
  // waits for that tree; an unreadable tree or a foreign page ignores `under` (AC-08).
  const underNeedsTree = url.under !== undefined && spaceKey !== null
  const tree = useKbTreeData(underNeedsTree ? (spaceKey ?? undefined) : undefined)
  const underWaits = underNeedsTree && tree.isPending
  const under = underNeedsTree && tree.data ? resolveUnderParam(url.under, tree.data.nodes) : undefined
  const { include_personal: includePersonal, ...withoutPersonal } = buildSearchParams({
    query: trimmed,
    spaceKey: spaceKey ?? undefined,
    underShortId: under?.shortId,
  })
  const base = personal ? { ...withoutPersonal, include_personal: includePersonal } : withoutPersonal
  const request = withActiveTeam(base, teamScope)
  // The key carries the whole request: a slower older answer lands in its own query and never shows over the
  // current one (AC-10).
  const search = useQuery({
    queryKey: queryKeys.kb.search({ ...request, scope }),
    queryFn: () => kbService.search(request),
    enabled: trimmed !== '' && scopeEnabled(teamScope) && !underWaits,
    retry: false,
  })

  const [tokenError, setTokenError] = useState<KbSearchTokenError | null>(null)
  const submitSeq = useRef(0)
  const personalId = useId()

  const listRef = useRef<HTMLUListElement>(null)

  const go = (next: SearchUrlState) => setParams(searchUrl(next), { replace: true })
  const current = { q, space: spaceKey, under: under?.shortId, personal }

  // Typed `in:KEY` / `under:title` resolve against the readable spaces and the tree to tokens; no match shows a
  // message and sends nothing (AC-09). The tree of the typed space is read through the shared query cache.
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const text = draft.trim()
    const seq = ++submitSeq.current
    const wantsSpace = text.toLowerCase().includes('in:')
    const readable = wantsSpace ? (spaceList.data ?? (await spaceList.refetch()).data ?? []) : []
    if (seq !== submitSeq.current) return
    const known = { spaces: readable, treeNodes: [] }
    let parsed = parseSearchInput(text, known)
    if (parsed.error === 'no-space') {
      setTokenError('no-space')
      return
    }
    if (text.toLowerCase().includes('under:')) {
      const treeSpace = parsed.space?.key ?? spaceKey
      let nodes: readonly { short_id: string; title: string }[] = []
      if (treeSpace) {
        try {
          const loaded = await queryClient.ensureQueryData({
            queryKey: queryKeys.kb.tree(treeSpace),
            queryFn: () => kbService.tree(treeSpace, {}),
          })
          nodes = loaded.nodes
        } catch {
          nodes = []
        }
      }
      if (seq !== submitSeq.current) return
      parsed = parseSearchInput(text, { ...known, treeNodes: nodes })
    }
    if (parsed.error) {
      setTokenError(parsed.error)
      return
    }
    setTokenError(null)
    const movedSpace = parsed.space !== undefined && parsed.space.key !== spaceKey
    go({
      q: parsed.query,
      space: parsed.space?.key ?? spaceKey,
      under: parsed.under?.shortId ?? (movedSpace ? undefined : url.under),
      personal,
    })
  }

  const links = () => Array.from(listRef.current?.querySelectorAll<HTMLAnchorElement>(`a[${HIT_LINK}]`) ?? [])

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'ArrowDown' || event.metaKey || event.ctrlKey || event.altKey) return
    const first = links()[0]
    if (!first) return
    event.preventDefault()
    first.focus()
  }

  // Arrow keys move between results; Enter on a link is native (same tab); Cmd/Ctrl+Enter clicks the
  // row's real `target="_blank"` anchor. Cmd/Ctrl+K is not handled here: the global palette owns it.
  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const current = (event.target as HTMLElement).closest<HTMLAnchorElement>(`a[${HIT_LINK}]`)
    if (!current) return
    if (event.key === 'Enter' && event.altKey && !event.metaKey && !event.ctrlKey) {
      // Alt+Enter: show the hit's level in the pane with the hit selected; the search page stays open.
      const rows = Array.from(listRef.current?.querySelectorAll('li[data-kb-hit]') ?? [])
      const found = hits[rows.indexOf(current.closest('li') as Element)]
      if (!found) return
      event.preventDefault()
      pane.requestReveal(found.space_key, found.id)
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      const row = current.closest('li')
      const newTab = row?.querySelector<HTMLAnchorElement>(`a[${HIT_NEW_TAB}]`)
      if (!newTab) return
      event.preventDefault()
      newTab.click()
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const all = links()
    const at = all.indexOf(current)
    event.preventDefault()
    if (event.key === 'ArrowDown') all[Math.min(at + 1, all.length - 1)]?.focus()
    else if (at <= 0) document.querySelector<HTMLInputElement>('input[data-kb-search-input]')?.focus()
    else all[at - 1]?.focus()
  }

  const hits = search.data ?? []
  const widerLevels = widerScopes({ space: spaceKey ?? undefined, under })
  const currentLevel: KbSearchScopeLevel = under ? 'folder' : spaceKey ? 'space' : 'all'
  const terms = searchTerms(trimmed)
  const empty = hits.length === 0
  const noAccess = search.isError && isNonRevealing(search.error)

  return (
    <section aria-label={t.resultsTitle} className="mx-auto flex w-full max-w-ay-doc flex-col gap-ay-16 p-ay-16">
      <MonoTitle>{t.resultsTitle}</MonoTitle>
      <form role="search" aria-label={t.formLabel} onSubmit={onSubmit} className="flex gap-ay-8">
        <Input
          type="search"
          size="lg"
          data-kb-search-input=""
          aria-label={t.queryLabel}
          value={draft}
          maxLength={KB_SEARCH_MAX_QUERY}
          wrapperClassName="flex-1"
          leading={
            <span aria-hidden="true" className="font-mono text-ay-lg text-ay-a">
              &gt;
            </span>
          }
          onChange={(event) => {
            setDraft(event.target.value)
            setTokenError(null)
          }}
          onKeyDown={onInputKeyDown}
        />
        <Button type="submit" variant="primary">
          {t.submit}
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-ay-8">
        {spaceKey ? (
          <Pill size="sm" onRemove={() => go({ ...current, space: null, under: undefined })}>
            {ts.tokenIn(spaceKey)}
          </Pill>
        ) : null}
        {under ? (
          <Pill size="sm" onRemove={() => go({ ...current, under: undefined })}>
            {ts.tokenUnder(under.title)}
          </Pill>
        ) : null}
        <div role="group" aria-label={ts.scopeLabel} className="flex flex-wrap items-center gap-ay-8">
          <Pill size="sm" state="open" aria-current="true">
            {SCOPE_LABEL[currentLevel]}
          </Pill>
          {widerLevels.map((step) => (
            <Button
              key={step.level}
              type="button"
              size="sm"
              variant="ghost"
              aria-label={ts.widenTo(SCOPE_LABEL[step.level])}
              onClick={() => go({ ...current, space: step.scope.space ?? null, under: undefined })}
            >
              {SCOPE_LABEL[step.level]}
            </Button>
          ))}
        </div>
        <label htmlFor={personalId} className="ml-auto flex items-center gap-ay-8 text-ay-sm text-ay-t2">
          <Switch id={personalId} checked={personal} onCheckedChange={(next) => go({ ...current, personal: next })} />
          {ts.includePersonal}
        </label>
      </div>
      {tokenError ? (
        <p role="alert" className="m-ay-0 rounded-ay-8 bg-ay-r px-ay-12 py-ay-8 text-ay-xs text-ay-m">
          {tokenError === 'no-space' ? ts.noSpaceMatch : ts.noPageMatch}
        </p>
      ) : null}
      {trimmed === '' ? (
        <p className="m-ay-0 text-ay-md text-ay-m">{t.emptyQuery}</p>
      ) : search.isPending ? (
        <SearchLoading />
      ) : search.isError && !noAccess ? (
        <ErrorState error={search.error} onRetry={() => void search.refetch()} context={{ operation: 'kb.search' }} />
      ) : empty || noAccess ? (
        <EmptyState icon={<PixelIcon name="search" size={EMPTY_ICON} />} title={t.noResults} />
      ) : (
        <>
          <p role="status" className="m-ay-0 text-ay-md text-ay-m">
            {t.resultsCount(hits.length)}
          </p>
          {isFullTextOnly(hits) ? (
            <p role="note" className="m-ay-0 rounded-ay-8 bg-ay-r px-ay-12 py-ay-8 text-ay-xs text-ay-m">
              {t.fullTextOnlyNote}
            </p>
          ) : null}
          <ul
            ref={listRef}
            aria-label={t.resultsLabel}
            onKeyDown={onListKeyDown}
            className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0"
          >
            {hits.map((hit, index) => (
              <Hit key={`${hit.id}-${index}`} hit={hit} terms={terms} />
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
