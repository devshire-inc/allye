import { useMemo } from 'react'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { Button, EmptyState, ErrorState } from '@v2/ui'
import { isNotFoundShape } from '@/lib/kb-url'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities } from '@/types/kb.types'
import type { KbSpaceProps } from './KbGroupRouter'
import { KbAgentLine } from './KbAgentLine'
import { KbFolderOverview, KbOverviewFrame } from './KbFolderOverview'
import { KbHomeLoading } from './KbHome'
import { KbNotFound } from './KbNotFound'
import { useKbDialogs } from './dialog-store'
import { kbHomeStrings } from './kb-home-state'
import { resolveKbLevel } from './kb-location'
import { useKbSpaceList, useKbTreeData } from './kb-queries'
import { buildKbSpaceEntries, resolveKbCurrentSpace, type KbSpaceEntry } from './kb-sidebar-state'

const t = kbStrings.sidebar
const h = kbHomeStrings.spaceHome
const ICON = 16
const EMPTY_ICON = 40

/** Today's empty-space offer (ALY-160.4, D-22): standard structure (projects), New page and templates, each gated. */
function KbEmptySpace({ space, kbCapabilities }: { space: KbSpaceEntry; kbCapabilities: KbCapabilities }) {
  const dialogs = useKbDialogs()
  const canCreate = useCan('kb.space.empty.create', { kbCapabilities })
  const canTemplates = useCan('kb.page.empty.templates', { kbCapabilities })
  const standard = canCreate && space.kind === 'project'
  return (
    <EmptyState
      icon={<PixelIcon name="kb" size={EMPTY_ICON} />}
      title={kbStrings.create.emptySpaceTitle}
      description={canCreate ? (standard ? h.emptyProjectBody : h.emptyWriterBody) : kbStrings.create.emptySpaceReadOnly}
      action={
        canCreate ? (
          <div className="flex flex-wrap items-center justify-center gap-ay-12">
            {standard ? (
              <Button
                variant="primary"
                size="sm"
                aria-label={kbStrings.create.standardStructureLabel}
                onClick={() => dialogs.show({ kind: 'template', spaceKey: space.key, parentId: null })}
              >
                {kbStrings.create.standardStructure}
              </Button>
            ) : null}
            <Button
              variant={standard ? 'ghost' : 'primary'}
              size="sm"
              aria-label={t.newNoteLabel}
              onClick={() => dialogs.show({ kind: 'create', spaceKey: space.key, parentId: null })}
            >
              <PixelIcon name="plus" size={ICON} />
              {kbStrings.create.newPage}
            </Button>
            {canTemplates ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => dialogs.show({ kind: 'template', spaceKey: space.key, parentId: null })}
              >
                {kbStrings.create.templatesLabel}
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    />
  )
}

/**
 * `/kb/:spaceKey` (space overview) and `/kb/:spaceKey?level=<short id>` (folder overview), ALY-253 AC-07, AC-09,
 * AC-25: one layout (`KbFolderOverview`), the space overview adding today's agent activity line and empty-space
 * templates (D-22). A `level` that is not a folder of this space's cached tree is the space overview
 * (`resolveKbLevel`). A space that is missing or unreadable (not listed, or a tree answering 400/403/404/422) is
 * the same `KbNotFound` as an unknown page (BR-05). The tree is the cached whole-space query: no new request.
 */
export function KbSpaceHome({ spaceKey, level }: KbSpaceProps) {
  const spaces = useKbSpaceList(spaceKey)
  const entries = useMemo(() => buildKbSpaceEntries(spaces.data), [spaces.data])
  const current = resolveKbCurrentSpace(spaceKey, entries, spaces.isSuccess)
  const currentKey = current.status === 'ready' ? current.key : undefined
  const tree = useKbTreeData(currentKey)
  const nodes = tree.data?.nodes
  const folder = useMemo(() => {
    if (!nodes) return null
    const id = resolveKbLevel(level, nodes)
    return id ? (nodes.find((n) => n.id === id) ?? null) : null
  }, [level, nodes])

  if (spaces.isError) {
    return (
      <KbOverviewFrame>
        <ErrorState error={spaces.error} onRetry={() => void spaces.refetch()} context={{ operation: 'kb.spaces' }} />
      </KbOverviewFrame>
    )
  }
  if (spaces.isPending) return <KbHomeLoading />
  if (current.status === 'not-found' || !currentKey) return <KbNotFound />
  if (tree.isError && isNotFoundShape(tree.error)) return <KbNotFound />
  if (tree.isError) {
    return (
      <KbOverviewFrame>
        <ErrorState error={tree.error} onRetry={() => void tree.refetch()} context={{ operation: 'kb.tree' }} />
      </KbOverviewFrame>
    )
  }
  if (!tree.data) return <KbHomeLoading />

  const space: KbSpaceEntry = entries.all.find((s) => s.key === currentKey) ?? { key: currentKey, name: currentKey, kind: 'project' }
  return (
    <KbFolderOverview
      space={space}
      tree={tree.data}
      folder={folder}
      activity={folder ? undefined : <KbAgentLine spaceKey={currentKey} nodes={tree.data.nodes} />}
      empty={folder ? undefined : <KbEmptySpace space={space} kbCapabilities={tree.data.capabilities} />}
    />
  )
}
