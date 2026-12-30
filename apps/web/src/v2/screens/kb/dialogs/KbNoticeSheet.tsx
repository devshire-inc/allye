import { Button, Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@v2/ui'

export interface KbNoticeSheetProps {
  title: string
  message: string
  /** `status` for a loading or empty note, `alert` for a refusal. */
  role?: 'status' | 'alert'
  closeLabel?: string
  onClose: () => void
}

/** Dialog (md and up) or bottom sheet (below) for a note without a form: loading, no access, nothing to pick. */
export function KbNoticeSheet({ title, message, role = 'status', closeLabel = 'Close', onClose }: KbNoticeSheetProps) {
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription role={role}>{message}</SheetDescription>
        </SheetHeader>
        <SheetFooter>
          <SheetClose asChild>
            <Button variant="secondary">{closeLabel}</Button>
          </SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
