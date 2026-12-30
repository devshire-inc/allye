import { useEffect, useState, type RefObject } from 'react'

// Decision buttons stay disabled until the panel stood still and visible (ALY-270 AC-18): a request that lands under
// the pointer or the keyboard cannot take a click meant for something else, and a panel armed off screen cannot be
// scrolled under one. Visible means a page that is not hidden and a panel inside the viewport. Any part of the panel
// counts, since it can be taller than the viewport, and bringing the rest in takes a scroll, which restarts the count.

export const ARM_DELAY_MS = 600

/**
 * True once the request's panel has been visible and unscrolled for ARM_DELAY_MS. A new id, a changed `restartKey`, a hidden page, leaving the
 * viewport or a scroll of anything that carries the panel starts over. With an observer and no element it never arms.
 */
export function useArmDelay(requestId: string, panelRef: RefObject<HTMLElement | null>, restartKey?: string | number): boolean {
  // The request id plus whatever else must start the count over (offered options, a closed prompt): one stamp.
  const stamp = restartKey === undefined ? requestId : `${requestId}\u0001${restartKey}`
  const [armedId, setArmedId] = useState<string | null>(null)

  useEffect(() => {
    const panel = panelRef.current
    const watched = typeof IntersectionObserver !== 'undefined'
    let onScreen = !watched
    let timer: ReturnType<typeof setTimeout> | undefined

    const restart = () => {
      clearTimeout(timer)
      setArmedId(null)
      if (onScreen && document.visibilityState !== 'hidden') timer = setTimeout(() => setArmedId(stamp), ARM_DELAY_MS)
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(panel)) restart()
    }

    restart()
    document.addEventListener('visibilitychange', restart)
    // Scroll does not bubble: only the capture phase sees every ancestor.
    const scrollOptions = { capture: true, passive: true }
    const observer = watched
      ? new IntersectionObserver((entries) => {
          const next = entries[entries.length - 1]?.isIntersecting
          if (next === undefined || next === onScreen) return
          onScreen = next
          restart()
        })
      : null
    if (observer) {
      if (panel) observer.observe(panel)
      document.addEventListener('scroll', onScroll, scrollOptions)
    }

    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', restart)
      observer?.disconnect()
      if (observer) document.removeEventListener('scroll', onScroll, scrollOptions)
    }
  }, [stamp, panelRef])

  // Compared here, not only reset above: the first commit of a new id is already disarmed.
  return armedId === stamp
}
