import { render } from '@testing-library/react'
import { StrictMode, useLayoutEffect, type ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireV2Root, useV2Root } from '@v2/switch/v2-root'

// ALY-70.10 (D-06): `ay-v2` on <html> (16px root, the base of the ay rem scales) only while v2 is
// active; v1 keeps the 14px html rule of index.css.
const isV2Root = () => document.documentElement.classList.contains('ay-v2')

function Holder({ active = true, children }: { active?: boolean; children?: ReactNode }) {
  useV2Root(active)
  return <>{children}</>
}

/** A descendant that measures in a layout effect: it records whether the 16px root was already on. */
function Probe({ seen }: { seen: boolean[] }) {
  useLayoutEffect(() => {
    seen.push(isV2Root())
  }, [seen])
  return null
}

afterEach(() => {
  document.documentElement.className = ''
})

describe('acquireV2Root', () => {
  it('marks <html> as v2 until the last holder releases (ref count), and release is idempotent', () => {
    expect(isV2Root()).toBe(false)
    const first = acquireV2Root()
    const second = acquireV2Root()
    expect(isV2Root()).toBe(true)

    first()
    first()
    expect(isV2Root()).toBe(true)

    second()
    expect(isV2Root()).toBe(false)
  })

  it('keeps the other classes of <html> (theme mode) untouched', () => {
    document.documentElement.className = 'dark'
    const release = acquireV2Root()
    expect(document.documentElement.className).toBe('dark ay-v2')
    release()
    expect(document.documentElement.className).toBe('dark')
  })
})

describe('useV2Root', () => {
  it('sets the class on mount and removes it on unmount', () => {
    const { unmount } = render(<Holder />)
    expect(isV2Root()).toBe(true)
    unmount()
    expect(isV2Root()).toBe(false)
  })

  it('follows `active` without remounting', () => {
    const { rerender, unmount } = render(<Holder active={false} />)
    expect(isV2Root()).toBe(false)
    rerender(<Holder active />)
    expect(isV2Root()).toBe(true)
    rerender(<Holder active={false} />)
    expect(isV2Root()).toBe(false)
    unmount()
  })

  it("sets the class before descendants' layout effects run, on first mount and on entering v2", () => {
    const onMount: boolean[] = []
    const first = render(
      <Holder>
        <Probe seen={onMount} />
      </Holder>,
    )
    expect(onMount).toEqual([true])
    first.unmount()

    const onEnter: boolean[] = []
    const { rerender, unmount } = render(<Holder active={false} />)
    rerender(
      <Holder active>
        <Probe seen={onEnter} />
      </Holder>,
    )
    expect(onEnter).toEqual([true])
    unmount()
  })

  it('survives StrictMode double effects', () => {
    const { unmount } = render(
      <StrictMode>
        <Holder />
      </StrictMode>,
    )
    expect(isV2Root()).toBe(true)
    unmount()
    expect(isV2Root()).toBe(false)
  })

  it('keeps the class while any of several nested or sibling holders is mounted', () => {
    const tree = (outer: boolean, inner: boolean, sibling: boolean) => (
      <StrictMode>
        {outer && (
          <div>
            <Holder />
            {inner && <Holder />}
          </div>
        )}
        {sibling && <Holder />}
      </StrictMode>
    )
    const { rerender, unmount } = render(tree(true, true, true))
    expect(isV2Root()).toBe(true)
    rerender(tree(true, false, true))
    expect(isV2Root()).toBe(true)
    rerender(tree(false, false, true))
    expect(isV2Root()).toBe(true)
    rerender(tree(false, false, false))
    expect(isV2Root()).toBe(false)
    rerender(tree(false, true, false))
    expect(isV2Root()).toBe(false)
    unmount()
  })
})
