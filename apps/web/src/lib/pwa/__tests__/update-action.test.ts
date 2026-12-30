// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getUpdateAction, setUpdateAction } from '../update-action'

// ALY-273.4 (D-17): the setter that hands the Reload action from the lazy sw-update module to the screens.

describe('update-action (D-17)', () => {
  afterEach(() => setUpdateAction(null))

  it('is null until an action is set', () => {
    expect(getUpdateAction()).toBeNull()
  })

  it('returns the action that was set, and running it runs that action', async () => {
    const action = vi.fn(() => Promise.resolve())
    setUpdateAction(action)
    expect(getUpdateAction()).toBe(action)
    await getUpdateAction()?.()
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('replaces the action and clears it with null', () => {
    const first = vi.fn(() => Promise.resolve())
    const second = vi.fn(() => Promise.resolve())
    setUpdateAction(first)
    setUpdateAction(second)
    expect(getUpdateAction()).toBe(second)
    setUpdateAction(null)
    expect(getUpdateAction()).toBeNull()
  })
})
