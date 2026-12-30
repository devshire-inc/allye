import { Button, Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@v2/ui'

import type { LiveRequest } from '@/types/live.types'

import { AuditList } from './AuditList'

// The way into a session's audit (AC-06): a trigger and the v2 Sheet, a right drawer on desktop and the bottom sheet
// on phones. Props only: the caller passes the context values, and without an available request list (a 404 for a
// non-owner, or an older API) nothing renders at all. The surface is `p` in both renderings: the bottom sheet's own `r`
// holds this text under 4.5:1 in some themes (NFR-03), and the sticky header paints that surface too.

const AUDIT_SURFACE = 'bg-ay-p'

export interface AuditEntryProps {
  requests: readonly LiveRequest[]
  available: boolean
}

export function AuditEntry({ requests, available }: AuditEntryProps) {
  if (!available) return null
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="ghost" size="sm">
          Audit
        </Button>
      </SheetTrigger>
      <SheetContent padded className={AUDIT_SURFACE}>
        <SheetHeader sticky className={AUDIT_SURFACE}>
          <div className="flex items-center justify-between gap-ay-8">
            <SheetTitle>Request audit</SheetTitle>
            <SheetCloseButton />
          </div>
          <SheetDescription>Read-only record of this session. The device name is informational and not verified.</SheetDescription>
        </SheetHeader>
        <AuditList requests={requests} />
      </SheetContent>
    </Sheet>
  )
}
