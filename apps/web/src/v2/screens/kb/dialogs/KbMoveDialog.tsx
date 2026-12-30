import { useCan } from '@v2/access'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@v2/ui'
import { kbStrings } from '@/lib/kb-strings'
import { useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { useKbTreeData } from '../kb-queries'
import { KbMovePicker } from '../KbMovePicker'
import { KbNoticeSheet } from './KbNoticeSheet'
import { kbDialogStrings } from './strings'

const s = kbDialogStrings.move

/**
 * "Move to..." (AC-04, ALY-161.2): hosts the Move picker in a Sheet (right panel at md and up, bottom sheet
 * below) for one or more pages of one space. There is no move across spaces (Copy to space stays). The move
 * is the same optimistic mutation as a drag; the failure is the picker's one inline `ErrorState`.
 */
export function KbMoveDialog({ request }: { request: Extract<KbDialogRequest, { kind: 'move' }> }) {
  const { close } = useKbDialogs()
  const tree = useKbTreeData(request.spaceKey)
  const canMove = useCan('kb.tree.reorder', { kbCapabilities: tree.data?.capabilities })

  if (tree.isError) {
    return <KbNoticeSheet title={s.title} message={kbStrings.shell.errors.generic} role="alert" onClose={close} />
  }
  if (tree.isPending) return <KbNoticeSheet title={s.title} message={s.loading} onClose={close} />
  if (!canMove) return <KbNoticeSheet title={s.title} message={s.notAllowed} role="alert" onClose={close} />

  return (
    <Sheet open onOpenChange={(open) => !open && close()}>
      <SheetContent className="h-ay-dvh-safe max-h-ay-dvh-safe md:h-dvh md:max-h-dvh">
        <SheetHeader>
          <SheetTitle>{s.title}</SheetTitle>
          <SheetDescription>{s.description(request.pageIds.length)}</SheetDescription>
        </SheetHeader>
        <KbMovePicker
          spaceKey={request.spaceKey}
          pageIds={request.pageIds}
          nodes={tree.data.nodes}
          onDone={close}
          onCancel={close}
        />
      </SheetContent>
    </Sheet>
  )
}
