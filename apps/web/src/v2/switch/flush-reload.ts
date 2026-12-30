import { flushAll } from '@/lib/local-drafts'
import { reloadPage } from '@v2/patterns/shared/reload'

/**
 * The user-pressed Reload of the error states (ALY-273.5, BR-03): the registered editors flush their pending drafts
 * (bounded at 2 s, never rejects), then the page reloads with the blur of `reloadPage`. Never throws.
 */
export async function flushAndReload(): Promise<void> {
  await flushAll(2000) // never rejects: a failing or slow flush is abandoned
  reloadPage()
}
