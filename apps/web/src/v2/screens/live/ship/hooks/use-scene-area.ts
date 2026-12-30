import { useLayoutEffect, useState, type RefObject } from 'react'

export interface SceneArea {
  w: number
  h: number
  dpr: number
}

const EMPTY: SceneArea = { w: 0, h: 0, dpr: 1 }

/** The CSS size of the element and the device pixel ratio (ALY-267 AC-07); a new value only when one changes. */
export function useSceneArea(ref: RefObject<HTMLElement | null>): SceneArea {
  const [area, setArea] = useState(EMPTY)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const update = (w: number, h: number) => {
      const dpr = window.devicePixelRatio || 1
      setArea((prev) => (prev.w === w && prev.h === h && prev.dpr === dpr ? prev : { w, h, dpr }))
    }
    const measure = () => {
      const box = element.getBoundingClientRect()
      update(box.width, box.height)
    }
    measure()

    // A new ratio at the same CSS size fires no ResizeObserver; each query matches one ratio, so it re-arms on change.
    let ratio: MediaQueryList | null = null
    const armRatio = () => {
      ratio?.removeEventListener('change', onRatio)
      ratio = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      ratio.addEventListener('change', onRatio)
    }
    const onRatio = () => {
      measure()
      armRatio()
    }
    armRatio()

    const observer = new ResizeObserver((entries) => {
      const rect = entries.at(-1)?.contentRect
      if (rect) update(rect.width, rect.height)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      ratio?.removeEventListener('change', onRatio)
    }
  }, [ref])

  return area
}
