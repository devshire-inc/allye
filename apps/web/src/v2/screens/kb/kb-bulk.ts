import { isRateLimited } from './kb-dialog-queries'

export interface BulkFailure {
  id: string
  error: unknown
}

export interface BulkResult {
  /** Ids that succeeded, in run order. They are not rolled back. */
  done: string[]
  /** Ids that failed, with their own error. */
  failed: BulkFailure[]
  /** The loop stopped on a rate limit (the page that met it is in `failed`). */
  stoppedByRateLimit: boolean
  /** Ids never tried because the loop stopped. */
  notRun: string[]
}

/**
 * Runs `action` for each id, ONE AT A TIME in the given order (ALY-161 BR-05, AC-06, AC-09, D-04). A failure
 * fails only its page and the loop goes on; a rate limit (`isRateLimited`) ends it, and the pages after it
 * are returned in `notRun`. It never throws and never undoes a page that is done.
 */
export async function runBulk(ids: readonly string[], action: (id: string) => Promise<unknown>): Promise<BulkResult> {
  const result: BulkResult = { done: [], failed: [], stoppedByRateLimit: false, notRun: [] }
  for (let at = 0; at < ids.length; at += 1) {
    const id = ids[at]
    try {
      await action(id)
      result.done.push(id)
    } catch (error) {
      result.failed.push({ id, error })
      if (isRateLimited(error)) {
        result.stoppedByRateLimit = true
        result.notRun = ids.slice(at + 1)
        break
      }
    }
  }
  return result
}
