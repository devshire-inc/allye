import { useId, useMemo } from 'react'
import { cn } from '@v2/ui/cn'
import { kbStrings } from '@/lib/kb-strings'
import type { KbPage, KbTreeNode } from '@/types/kb.types'
import { kbFolderPath } from './kb-home-state'
import { useKbSpaceList, useKbTreeData } from './kb-queries'
import { buildKbSpaceEntries, KB_COMPANY_KEY, KB_PERSONAL_KEY, type KbSpaceEntry } from './kb-sidebar-state'
import { useKbShell } from './kb-shell-context'
import { kbSpaceTile, kbSpaceVisibility } from './kb-tree-model'
import { paneStrings } from './pane-strings'

const t = paneStrings.place

/** Where the open page lives: its space and its folders, root first (never the page itself). */
export interface KbPagePlace {
  spaceKey: string
  space: KbSpaceEntry
  ancestors: KbTreeNode[]
  /** The parent folder, `undefined` for a top-level page. */
  parent: KbTreeNode | undefined
}

/** Space key of the open page: the shell's, else the segment of its canonical path. */
export function useKbPageSpaceKey(page: Pick<KbPage, 'url_path'>): string {
  const shell = useKbShell()
  return shell.spaceKey ?? page.url_path.split('/')[2] ?? ''
}

function fallbackSpace(spaceKey: string, kind: KbPage['space_kind']): KbSpaceEntry {
  if (spaceKey === KB_PERSONAL_KEY || kind === 'personal')
    return {
      key: spaceKey,
      name: kbStrings.shell.spacePersonal,
      kind: 'personal',
    }
  if (spaceKey === KB_COMPANY_KEY || kind === 'company')
    return {
      key: spaceKey,
      name: kbStrings.shell.spaceCompany,
      kind: 'company',
    }
  return { key: spaceKey, name: spaceKey, kind: 'project' }
}

/**
 * The page's place (ALY-253.5) from the CACHED spaces list and space tree (the queries the pane already holds: no
 * new request). Until they answer the space falls back to its key (Company, Personal) and the path is empty.
 */
export function useKbPagePlace(page: Pick<KbPage, 'id' | 'url_path' | 'space_kind'>): KbPagePlace {
  const spaceKey = useKbPageSpaceKey(page)
  const tree = useKbTreeData(spaceKey)
  const spaces = useKbSpaceList(spaceKey)
  const nodes = tree.data?.nodes
  const space = useMemo(
    () => buildKbSpaceEntries(spaces.data).all.find((entry) => entry.key === spaceKey) ?? fallbackSpace(spaceKey, page.space_kind),
    [spaces.data, spaceKey, page.space_kind],
  )
  const ancestors = useMemo(() => (nodes ? kbFolderPath(nodes, page.id).slice(0, -1) : []), [nodes, page.id])
  return {
    spaceKey,
    space,
    ancestors,
    parent: ancestors[ancestors.length - 1],
  }
}

const titleOf = (node: KbTreeNode) => node.title || kbStrings.shell.untitled

/** "Space / Folder / Folder" (F33 path row, F39 phone path line). */
export function kbPlacePath(place: Pick<KbPagePlace, 'space' | 'ancestors'>): string {
  return [place.space.name, ...place.ancestors.map(titleOf)].join(' / ')
}

/** "Name (KEY)": the project key, `CO` for Company and `ME` for Personal (the tile text, BR-12). */
export function kbPlaceSpaceLabel(space: KbSpaceEntry): string {
  const key = space.kind === 'project' ? space.key : kbSpaceTile(space).text
  return `${space.name} (${key})`
}

/**
 * "WHERE THIS PAGE LIVES" (ALY-253 F33, D-18, D-23): the first block of the page's right column. A 280 card (the
 * `palette-aside` token, clamped by the rail's padding), dashed b2, radius 12, mono; rows path / space "Name (KEY)" /
 * visible to, the key column 92 px in the accent. "written by" is out of scope (no data, D-07). Titles are text.
 */
export function KbPlaceCard({ page }: { page: Pick<KbPage, 'id' | 'url_path' | 'space_kind'> }) {
  const place = useKbPagePlace(page)
  const titleId = useId()
  const rows: Array<[string, string]> = [
    [t.path, kbPlacePath(place)],
    [t.space, kbPlaceSpaceLabel(place.space)],
    [t.visibleTo, kbSpaceVisibility(place.space)],
  ]
  return (
    <section
      aria-labelledby={titleId}
      className={cn(
        'flex w-ay-palette-aside max-w-full shrink-0 flex-col gap-ay-6 rounded-ay-12 border border-dashed border-ay-b2 bg-ay-p',
        'px-ay-14 py-ay-12 font-mono text-ay-sm text-ay-t2',
      )}
    >
      <span id={titleId} className="text-ay-xs uppercase tracking-widest text-ay-m">
        {t.title}
      </span>
      <dl className="m-ay-0 flex flex-col gap-ay-6">
        {rows.map(([key, value]) => (
          <div key={key} className="flex gap-ay-10">
            <dt className="w-ay-kb-place-key shrink-0 text-ay-a">{key}</dt>
            <dd dir="auto" className="m-ay-0 min-w-ay-0 break-words">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
