import { useState } from 'react'
import { useCan } from '@v2/access'
import { Button } from '@v2/ui'
import type { KbPageSession } from '@/components/kb/editor/page-context'
import { kbStrings } from '@/lib/kb-strings'
import { KB_TEMPLATES } from '@/lib/kb-templates'
import type { KbCapabilities } from '@/types/kb.types'

/**
 * Template chips above the body of an EMPTY page (ALY-73.27; AC-04, BR-03), the v2 copy of v1's
 * `KbEmptyPage`. Writers only (gate `kb.page.empty.templates`, from the page's own capabilities). The
 * template text is the local `KB_TEMPLATES` constant and goes into the document only through the page
 * session (`insertMarkdown`; a failed save of it surfaces through the session's own error toast).
 * `empty` is the live state the page derives from the editor's changes, so the hint disappears as soon
 * as the user types; a chip also hides the row at once (v1 behavior).
 *
 * Dropped (listed as PR deviations): the standard structure, capture and meeting-date offers.
 */

const t = kbStrings.create

interface KbEmptyPageProps {
  session: KbPageSession
  kbCapabilities: KbCapabilities | undefined
  /** The document has no content right now. */
  empty: boolean
}

export function KbEmptyPage({ session, kbCapabilities, empty }: KbEmptyPageProps) {
  const allowed = useCan('kb.page.empty.templates', { kbCapabilities })
  const [used, setUsed] = useState(false)
  if (!allowed || !empty || used) return null
  return (
    <section aria-label={t.templatesLabel} className="flex flex-col gap-ay-8 text-ay-sm text-ay-t2">
      <ul className="m-ay-0 flex list-none flex-wrap gap-ay-8 p-ay-0">
        {KB_TEMPLATES.map((template) => {
          const name = t.templates[template.id]
          return (
            <li key={template.id}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-label={t.templateInsert(name)}
                onClick={() => {
                  session.insertMarkdown(template.markdown)
                  setUsed(true)
                }}
              >
                {name}
              </Button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
