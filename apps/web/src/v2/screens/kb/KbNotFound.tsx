import { Link } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { Button, EmptyState } from '@v2/ui'
import { kbStrings } from '@/lib/kb-strings'

const ICON = 40

/**
 * The ONE view for unknown, unreadable and malformed pages and spaces (AC-07, BR-05): no props, no
 * server message, no status-dependent branch, and the URL is never echoed, so a missing and an
 * unreadable page cannot be told apart.
 */
export function KbNotFound() {
  return (
    <EmptyState
      icon={<PixelIcon name="help" size={ICON} />}
      title={kbStrings.shell.notFoundTitle}
      description={kbStrings.shell.notFoundBody}
      action={
        <Button variant="primary" size="sm" asChild>
          <Link to="/kb">{kbStrings.shell.backToKb}</Link>
        </Button>
      }
      className="h-full"
    />
  )
}
