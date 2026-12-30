import { act, render, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { hasDirtyWork, registerDirtyWork, useDirtyWork } from '../dirty-work'

// ALY-292.2 (AC-04, D-03): the pull-based dirty-work registry the stale-chunk reload reads.

describe('dirty-work registry', () => {
  it('reports no dirty work when nothing is registered', () => {
    expect(hasDirtyWork()).toBe(false)
  })

  it('reports dirty work while a registered probe answers true, and clean once it answers false', () => {
    let dirty = true
    const unregister = registerDirtyWork(() => dirty)
    expect(hasDirtyWork()).toBe(true)
    dirty = false
    expect(hasDirtyWork()).toBe(false)
    unregister()
  })

  it('forgets a probe on unregister, and unregister twice is harmless', () => {
    const unregister = registerDirtyWork(() => true)
    expect(hasDirtyWork()).toBe(true)
    unregister()
    expect(hasDirtyWork()).toBe(false)
    expect(() => unregister()).not.toThrow()
  })

  it('is dirty when any of several probes is dirty and stays dirty until the last one clears', () => {
    const first = registerDirtyWork(() => true)
    const second = registerDirtyWork(() => true)
    const clean = registerDirtyWork(() => false)
    expect(hasDirtyWork()).toBe(true)
    first()
    expect(hasDirtyWork()).toBe(true)
    second()
    expect(hasDirtyWork()).toBe(false)
    clean()
  })

  it('counts a probe that throws as dirty, never rethrows, and still reads the others', () => {
    const unregister = registerDirtyWork(() => {
      throw new Error('probe failed')
    })
    expect(() => hasDirtyWork()).not.toThrow()
    expect(hasDirtyWork()).toBe(true)
    unregister()
    expect(hasDirtyWork()).toBe(false)
  })

  it('registers the same probe function for two owners independently', () => {
    const probe = () => true
    const a = registerDirtyWork(probe)
    const b = registerDirtyWork(probe)
    a()
    expect(hasDirtyWork()).toBe(true)
    b()
    expect(hasDirtyWork()).toBe(false)
  })
})

describe('useDirtyWork', () => {
  it('follows a boolean flag and unregisters on unmount', () => {
    const { rerender, unmount } = renderHook(({ dirty }) => useDirtyWork(dirty), { initialProps: { dirty: false } })
    expect(hasDirtyWork()).toBe(false)
    rerender({ dirty: true })
    expect(hasDirtyWork()).toBe(true)
    rerender({ dirty: false })
    expect(hasDirtyWork()).toBe(false)
    rerender({ dirty: true })
    expect(hasDirtyWork()).toBe(true)
    unmount()
    expect(hasDirtyWork()).toBe(false)
  })

  it('reads a probe function at pull time, not at render time', () => {
    let dirty = false
    const probe = vi.fn(() => dirty)
    const { unmount } = renderHook(() => useDirtyWork(probe))
    expect(hasDirtyWork()).toBe(false)
    dirty = true
    expect(hasDirtyWork()).toBe(true)
    unmount()
    expect(hasDirtyWork()).toBe(false)
  })

  it('keeps one registration across renders and uses the latest probe', () => {
    let calls = 0
    const { rerender, unmount } = renderHook(({ n }) => useDirtyWork(() => (calls += 1) > 0 && n === 2), {
      initialProps: { n: 1 },
    })
    expect(hasDirtyWork()).toBe(false)
    rerender({ n: 2 })
    expect(hasDirtyWork()).toBe(true)
    unmount()
    expect(hasDirtyWork()).toBe(false)
  })

  it('unregisters when the owning component unmounts', () => {
    function Form() {
      useDirtyWork(true)
      return null
    }
    const view = render(<Form />)
    expect(hasDirtyWork()).toBe(true)
    act(() => view.unmount())
    expect(hasDirtyWork()).toBe(false)
  })
})
