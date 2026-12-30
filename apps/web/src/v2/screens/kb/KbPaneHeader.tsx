import { forwardRef, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { IconButton } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING, FOCUS_WITHIN_RING } from '@v2/ui/focus'
import { KB_SEARCH_MAX_QUERY } from './kb-search-state'
import type { KbScopeToken } from './kb-tree-model'
import { paneStrings } from './pane-strings'

const t = paneStrings.tree
const s = paneStrings.search
const ICON = 12

export interface KbPaneHeaderProps {
  /** Collapse-all (AC-11): every space and folder of every group. */
  onCollapseAll: () => void
  /** Header "+" (D-10): a new page under the selection. */
  onCreate: () => void
  createDisabled?: boolean
}

/**
 * Pane header (ALY-253 F2, F3, AC-01, AC-11, AC-24): "kb_" and its subtitle link to the root overview `/kb`, the
 * collapse-all button and the "+" New page button.
 */
export function KbPaneHeader({ onCollapseAll, onCreate, createDisabled = false }: KbPaneHeaderProps) {
  return (
    <div className="flex items-center gap-ay-8 px-ay-2 pb-ay-4">
      <Link
        to="/kb"
        aria-label={t.home}
        className={cn(FOCUS_RING, 'flex min-w-0 flex-1 flex-col rounded-ay-4 text-left')}
      >
        <span className="font-mono text-ay-lg font-bold text-ay-t">
          kb<span className="text-ay-a">_</span>
        </span>
        <span className="truncate font-mono text-ay-2xs text-ay-m">{t.subtitle}</span>
      </Link>
      <IconButton
        size="sm"
        variant="secondary"
        className="text-ay-t2"
        label={t.collapseAll}
        icon={<PixelIcon name="minimize" size={ICON} />}
        onClick={onCollapseAll}
      />
      <IconButton
        size="sm"
        variant="primary"
        label={t.newPage}
        icon={<PixelIcon name="plus" size={ICON} />}
        disabled={createDisabled}
        onClick={onCreate}
      />
    </div>
  )
}

export interface KbPaneSearchProps {
  /** Scope of the selection (BR-09): the chip shows `chip`, a submit sends `params`. */
  scope: KbScopeToken
}

/**
 * Pane search box (ALY-253 F4, F5, AC-18, D-20): ">" prompt, the scope chip, the field and the "/" key hint. Enter
 * opens `/kb/search` with the typed query plus the scope's own parameters (`space`, `under` short id), never the
 * chip text re-parsed; an empty query does nothing. `/` from the pane focuses the field (`data-kb-pane-search`).
 */
export const KbPaneSearch = forwardRef<HTMLInputElement, KbPaneSearchProps>(function KbPaneSearch({ scope }, ref) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const q = query.trim()
    if (q === '') return
    const params = new URLSearchParams({ q })
    if (scope.params.space) params.set('space', scope.params.space)
    if (scope.params.under) params.set('under', scope.params.under)
    navigate({ pathname: '/kb/search', search: params.toString() })
  }
  return (
    <form
      role="search"
      aria-label={s.label}
      onSubmit={submit}
      className={cn(
        FOCUS_WITHIN_RING,
        'flex h-ay-kb-search shrink-0 items-center gap-ay-6 overflow-hidden rounded-ay-8 border border-ay-b2 bg-ay-bg px-ay-10',
      )}
    >
      <span aria-hidden="true" className="font-mono text-ay-a">
        &gt;
      </span>
      <span
        aria-hidden="true"
        data-testid="kb-scope-chip"
        className="flex h-ay-kb-chip shrink-0 items-center whitespace-nowrap rounded-ay-4 border border-ay-b2 bg-ay-as px-ay-6 font-mono text-ay-sm text-ay-a"
      >
        {scope.chip}
      </span>
      <input
        ref={ref}
        type="search"
        data-kb-pane-search=""
        aria-label={s.label}
        aria-description={`${s.scope} ${scope.chip}`}
        placeholder={s.placeholder}
        value={query}
        maxLength={KB_SEARCH_MAX_QUERY}
        onChange={(event) => setQuery(event.target.value)}
        className="min-w-0 flex-1 bg-transparent font-mono text-ay-sm text-ay-t outline-none placeholder:text-ay-m"
      />
      <kbd aria-hidden="true" className="shrink-0 rounded-ay-4 border border-ay-b2 px-ay-6 font-mono text-ay-2xs text-ay-m">
        /
      </kbd>
    </form>
  )
})
