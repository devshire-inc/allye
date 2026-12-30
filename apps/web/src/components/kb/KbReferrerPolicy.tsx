import { useEffect } from 'react'

/**
 * Scoped `Referrer-Policy: same-origin` (AC-38): a `<meta name="referrer">` that exists only while
 * the KB shell is mounted, so page URLs never reach another origin through the Referer header.
 */
export function KbReferrerPolicy() {
  useEffect(() => {
    const meta = document.createElement('meta')
    meta.name = 'referrer'
    meta.content = 'same-origin'
    document.head.appendChild(meta)
    return () => {
      meta.remove()
    }
  }, [])
  return null
}
