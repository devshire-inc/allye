import { useInsertionEffect } from 'react'
import { V2_ROOT_CLASS } from '@v2/tokens/root'

/**
 * The v2 root (ALY-70.10, D-06): `ay-v2` on <html> switches the root font size to 16px (root.css),
 * the base of the ay rem scales, while v2 is active; without it v1 keeps the 14px html rule of
 * index.css. Ref-counted, so nested or repeated holders (VersionedLayout and UiRoute together,
 * StrictMode double effects) keep the class until the last one releases.
 */
let holders = 0

/** Marks <html> as v2 until the returned release runs (idempotent); other <html> classes are untouched. */
export function acquireV2Root(): () => void {
  holders += 1
  document.documentElement.classList.add(V2_ROOT_CLASS)
  let released = false
  return () => {
    if (released) return
    released = true
    holders -= 1
    if (holders === 0) document.documentElement.classList.remove(V2_ROOT_CLASS)
  }
}

/**
 * Holds the v2 root while `active` is true and the component is mounted. An insertion effect runs in
 * the mutation phase, before any layout effect or ref of the tree, so descendants that measure on
 * their first v2 commit already see the 16px root (and no 14px frame is painted). It only touches
 * <html> classes, never React state.
 */
export function useV2Root(active: boolean): void {
  useInsertionEffect(() => (active ? acquireV2Root() : undefined), [active])
}
