import { useEffect, useState, useSyncExternalStore } from 'react'

// Pause and visibility rules of the Live screen (ALY-208 BR-06): animation stops while the document is hidden;
// the safety poll runs only while the session area is on screen (ALY-259 plan decision c).

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange)
  return () => document.removeEventListener('visibilitychange', onChange)
}

/** True while the document is hidden (background tab). */
export function usePageHidden(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.hidden,
    () => false,
  )
}

/**
 * True while the element (held in state through a callback ref, so an element that mounts later is
 * observed too) is outside the viewport; false while there is no element or IntersectionObserver is
 * unavailable (ALY-215 BR-08 poll gate).
 */
export function useElementOffscreen(el: Element | null): boolean {
  const [offscreen, setOffscreen] = useState(false)
  // IntersectionObserver reports the new element's state on observe.
  useEffect(() => observeOffscreen(el, setOffscreen), [el])
  return offscreen
}

function observeOffscreen(el: Element | null, set: (offscreen: boolean) => void): (() => void) | undefined {
  if (!el || typeof IntersectionObserver === 'undefined') return undefined
  const observer = new IntersectionObserver((entries) => {
    const last = entries[entries.length - 1]
    if (last) set(!last.isIntersecting)
  })
  observer.observe(el)
  return () => observer.disconnect()
}
