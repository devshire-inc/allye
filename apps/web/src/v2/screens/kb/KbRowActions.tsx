import { useCallback, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { IconButton, RowMenu, notifyError, toast, useConfirm, type RowMenuEntry } from '@v2/ui'
import { descendantIds, safeKbPath } from '@/components/kb/kb-tree-utils'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbTreeNode } from '@/types/kb.types'
import { useKbDialogs } from './dialog-store'
import { kbDialogStrings } from './dialogs/strings'
import { kbSpacePath } from './kb-home-state'
import { kbLevelTo } from './kb-location'
import { useDeleteKbNode, useKbFavourites } from './kb-queries'
import { KB_NO_CAPABILITIES } from './kb-shell-context'
import { KB_PERSONAL_KEY, kbSpaceLink } from './kb-sidebar-state'
import type { KbNodeRowRef } from './kb-tree-model'
import { paneStrings } from './pane-strings'

const t = kbStrings.sidebar
const tt = paneStrings.tree
const ICON = 12

export interface KbRowActionsProps<Row extends KbNodeRowRef = KbNodeRowRef> {
  /** The row's node (structural: tree rows and the drill rows of the phone levels both fit). */
  node: Row
  /** Space key, `~me` or `_company`. */
  spaceKey: string
  /** Capabilities of the tree response; none = read only. */
  capabilities?: KbCapabilities
  /** The open page: leaving it behind (it or an ancestor was trashed) goes to the space root. */
  activePageId?: string
  /** The whole space tree, to know the doomed subtree. */
  allNodes: readonly KbTreeNode[]
  /** The row is in the trash (success only): the caller moves focus to a neighbouring row. */
  onAfterDelete?: (node: Row) => void
  /** Touch rows: one ⋯ only, "New page inside" as its first entry instead of the `+` button (fidelity F36). */
  touch?: boolean
}

/**
 * Trailing actions of one node row of the KB tree (ALY-253 BR-04, BR-13, AC-09, AC-22; first ALY-159.6): `+` add
 * subpage, and the row menu. A folder (`hasChildren`) starts it with "Open overview" (`/kb/:space?level=<short id>`)
 * and "Open page" (its own page): the only ways from a folder row to its overview or body, since a click on the
 * row title only toggles it. Then Copy to space, Move to…, favourite and Move to trash, each behind the same
 * `useCan` ids as the old tree. Forbidden looks like absent; clicks never reach the row. On touch rows (`touch`) the
 * `+` becomes the menu's first entry, "New page inside", so the row carries a single ⋯.
 */
export function KbRowActions<Row extends KbNodeRowRef>({
  node: row,
  spaceKey,
  capabilities,
  activePageId,
  allNodes,
  onAfterDelete,
  touch = false,
}: KbRowActionsProps<Row>) {
  const kbCapabilities = capabilities ?? KB_NO_CAPABILITIES
  const navigate = useNavigate()
  const confirm = useConfirm()
  const dialogs = useKbDialogs()
  const favourites = useKbFavourites()
  const remove = useDeleteKbNode(spaceKey)
  const canCreateChild = useCan('kb.page.create-child', { kbCapabilities })
  const canCopy = useCan('kb.page.copy-to-space', { kbCapabilities })
  const canDelete = useCan('kb.page.delete', { kbCapabilities })
  const canMove = useCan('kb.tree.reorder', { kbCapabilities })
  const node = row.node

  const trash = useCallback(async () => {
    const ok = await confirm({
      title: kbStrings.trash.deleteTitle,
      description: kbStrings.trash.deleteBody,
      confirmLabel: kbStrings.trash.deleteConfirm,
      cancelLabel: kbStrings.trash.deleteCancel,
      tone: 'danger',
    })
    if (!ok) return
    const doomed = descendantIds(allNodes as KbTreeNode[], node.id)
    doomed.add(node.id)
    try {
      await remove.mutateAsync(node.id)
    } catch (error) {
      notifyError(error, { operation: 'kb.delete' })
      return
    }
    toast.success(kbStrings.trash.deletedNotice)
    if (activePageId && doomed.has(activePageId)) navigate(kbSpaceLink(spaceKey))
    onAfterDelete?.(row)
  }, [confirm, allNodes, node.id, remove, activePageId, navigate, spaceKey, onAfterDelete, row])

  // An unreadable space has no rows to act on: nothing, not even the device-local favourite.
  if (!kbCapabilities.read) return null

  const title = row.title || t.untitled
  const favourite = favourites.isFavourite(node.short_id)
  const createChild = () => dialogs.show({ kind: 'create', spaceKey, parentId: node.id })
  const items: RowMenuEntry[] = []
  if (touch && canCreateChild) {
    items.push({ id: 'new-page', label: tt.newPageInside, icon: <PixelIcon name="plus" size={ICON} />, onSelect: createChild })
    items.push({ type: 'separator' })
  }
  if (row.hasChildren) {
    items.push({
      id: 'overview',
      label: tt.openOverview,
      icon: <PixelIcon name="folderopen" size={ICON} />,
      onSelect: () => navigate(kbLevelTo(kbSpacePath(spaceKey), node.short_id)),
    })
    const pagePath = safeKbPath(node.url_path)
    if (pagePath) {
      items.push({
        id: 'page',
        label: tt.openPage,
        icon: <PixelIcon name="docs" size={ICON} />,
        onSelect: () => navigate(pagePath),
      })
    }
    items.push({ type: 'separator' })
  }
  if (canCopy) {
    items.push({
      id: 'copy',
      label: kbStrings.personal.copyAction,
      icon: <PixelIcon name="copy" size={ICON} />,
      onSelect: () =>
        dialogs.show({
          kind: 'copy',
          pageId: node.id,
          title: node.title,
          personal: node.space_kind === 'personal' || spaceKey === KB_PERSONAL_KEY,
        }),
    })
  }
  if (canMove) {
    items.push({
      id: 'move',
      label: kbDialogStrings.move.title,
      icon: <PixelIcon name="move" size={ICON} />,
      onSelect: () => dialogs.show({ kind: 'move', pageIds: [node.id], spaceKey }),
    })
  }
  items.push({
    id: 'favourite',
    label: favourite ? t.unfavourite : t.favourite,
    icon: <PixelIcon name="star" size={ICON} />,
    onSelect: () => favourites.toggle(node.short_id),
  })
  if (canDelete) {
    items.push({ type: 'separator' })
    items.push({
      id: 'trash',
      label: kbStrings.trash.deleteAction,
      icon: <PixelIcon name="trash" size={ICON} />,
      danger: true,
      onSelect: () => void trash(),
    })
  }

  const actions: ReactNode = (
    <>
      {canCreateChild && !touch ? (
        <IconButton
          size="sm"
          label={t.addSubpage(title)}
          icon={<PixelIcon name="plus" size={ICON} />}
          onClick={(event) => {
            event.stopPropagation()
            createChild()
          }}
        />
      ) : null}
      <RowMenu items={items} label={t.nodeMenu(title)} />
    </>
  )
  return actions
}

export interface KbSpaceRowActionsProps {
  spaceKey: string
  /** Display name of the space (the menu's accessible name). */
  name: string
  /** Capabilities of the space's tree; none until it loaded. */
  capabilities?: KbCapabilities
  /** Touch rows: one ⋯ only, "New page inside" as its first entry instead of the `+` button. */
  touch?: boolean
}

/**
 * Trailing actions of a space row (ALY-253 BR-04, AC-07, AC-09): `+` New page at the space root (create gate) and
 * the menu with "Open overview" (`/kb/:space`), the only way from the space row to its overview. On touch rows the
 * `+` is the menu's first entry, "New page inside".
 */
export function KbSpaceRowActions({ spaceKey, name, capabilities, touch = false }: KbSpaceRowActionsProps) {
  const navigate = useNavigate()
  const dialogs = useKbDialogs()
  const canCreate = useCan('kb.page.create-child', { kbCapabilities: capabilities ?? KB_NO_CAPABILITIES })
  const createRoot = () => dialogs.show({ kind: 'create', spaceKey, parentId: null })
  const items: RowMenuEntry[] = [
    ...(touch && canCreate
      ? [{ id: 'new-page', label: tt.newPageInside, icon: <PixelIcon name="plus" size={ICON} />, onSelect: createRoot }]
      : []),
    {
      id: 'overview',
      label: tt.openOverview,
      icon: <PixelIcon name="folderopen" size={ICON} />,
      onSelect: () => navigate(kbSpacePath(spaceKey)),
    },
  ]
  return (
    <>
      {canCreate && !touch ? (
        <IconButton
          size="sm"
          label={tt.newPageIn(name)}
          icon={<PixelIcon name="plus" size={ICON} />}
          onClick={(event) => {
            event.stopPropagation()
            createRoot()
          }}
        />
      ) : null}
      <RowMenu items={items} label={tt.spaceMenu(name)} />
    </>
  )
}
