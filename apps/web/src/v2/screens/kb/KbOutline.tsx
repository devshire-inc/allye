import { Link } from 'react-router-dom'
import { findKbPageContent, scrollToKbFragment, type KbOutlineHeading } from '@/components/kb/editor/page-links'
import { kbStrings } from '@/lib/kb-strings'

const r = kbStrings.rail

/** Indent per heading level below the shallowest one (token steps; deeper levels share the last). */
const INDENT = ['pl-ay-8', 'pl-ay-16', 'pl-ay-24', 'pl-ay-32', 'pl-ay-40', 'pl-ay-40'] as const

interface KbOutlineProps {
  pageId: string
  headings: KbOutlineHeading[]
}

/**
 * Outline tab: the page's headings. A click scrolls inside THIS page's content (never a lookalike id
 * elsewhere) and replaces the location fragment through the router; the link target is the router's own
 * `{ hash }` (heading slugs are validated by the helpers that produced them).
 */
export function KbOutline({ pageId, headings }: KbOutlineProps) {
  const minLevel = Math.min(...headings.map((h) => h.level))
  return (
    <nav aria-label={r.outline.label}>
      <ul className="flex flex-col gap-ay-2">
        {headings.map((heading, index) => {
          const label = heading.text || r.outline.untitled
          return (
            <li key={`${heading.slug}-${index}`} className={INDENT[Math.min(heading.level - minLevel, INDENT.length - 1)]}>
              <Link
                to={{ hash: `#${encodeURIComponent(heading.slug)}` }}
                replace
                aria-label={r.outline.item(label)}
                className="block truncate rounded-ay-8 px-ay-8 py-ay-4 text-ay-md text-ay-t2 hover:bg-ay-r hover:text-ay-t"
                onClick={() => {
                  scrollToKbFragment(heading.slug, findKbPageContent(pageId))
                }}
              >
                {label}
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
