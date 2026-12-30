import { field, list, type AppApi } from './app.ts'
import { e2eEnv } from './env.ts'
import { assertNonProdHost, E2eGuardError } from './prod-guard.ts'
import { assertOwnedByRun } from './safety.ts'

/**
 * Data of the spec, task and KB flows. Specs and tasks cannot be deleted (D-21): teardown cancels
 * them; KB pages go to the trash. Teardown only touches records whose title carries the run prefix.
 */

export interface ProjectRef {
  id: string
  key: string
}

const enc = encodeURIComponent

/**
 * The sandbox project of the spec and task flows: E2E_PROJECT_KEY, required by those flows (the
 * account needs to create, submit, self-approve and start there). Missing: the flow fails, it does not
 * fall back to another project.
 */
export async function resolveProject(api: AppApi): Promise<ProjectRef> {
  const key = e2eEnv().projectKey
  if (!key) {
    throw new Error(
      'E2E prerequisite: set E2E_PROJECT_KEY to the KEY of a sandbox project (this flow creates and cancels specs and tasks there).',
    )
  }
  const project = await api.call('GET', `/api/projects/${enc(key)}`)
  return { id: field(project, 'id', `project ${key}`), key: field(project, 'key', `project ${key}`) }
}

const reason = (): string => `e2e teardown (run ${e2eEnv().runId})`

/** Title of an API record, read back just before teardown touches it. */
const titleOf = (record: unknown): unknown =>
  typeof record === 'object' && record !== null ? Reflect.get(record, 'title') : undefined

/**
 * Cancels a spec of this run (its title must start with the run prefix, else teardown refuses
 * and reports it) unless it is already done or cancelled.
 */
export async function cancelSpec(api: AppApi, specKey: string): Promise<void> {
  const spec = await api.call('GET', `/api/specs/${enc(specKey)}`)
  assertOwnedByRun(titleOf(spec), e2eEnv().prefix, `spec ${specKey}`)
  const status = field(spec, 'status', `spec ${specKey}`)
  if (status === 'done' || status === 'cancelled') return
  await api.call('POST', `/api/specs/${enc(specKey)}/cancel`, { reason: reason() })
}

/** Cancels a task of this run (same ownership check) unless it is already done or cancelled. */
export async function cancelTask(api: AppApi, taskKey: string): Promise<void> {
  const task = await api.call('GET', `/api/tasks/${enc(taskKey)}`)
  assertOwnedByRun(titleOf(task), e2eEnv().prefix, `task ${taskKey}`)
  const status = field(task, 'status', `task ${taskKey}`)
  if (status === 'done' || status === 'cancelled') return
  await api.call('POST', `/api/tasks/${enc(taskKey)}/cancel`, { comment: reason() })
}

/** Moves a KB page of this run to the trash (same ownership check; an edited title keeps the prefix). */
export async function trashKbPage(api: AppApi, pageId: string): Promise<void> {
  const page = await api.call('GET', `/api/kb/pages/${enc(pageId)}`)
  assertOwnedByRun(titleOf(page), e2eEnv().prefix, `KB page ${pageId}`)
  await api.call('DELETE', `/api/kb/pages/${enc(pageId)}`)
}

/** What the prefix-checked purge needs besides the API: the run prefix and the PROD guard inputs. */
export interface KbPurgeContext {
  /** `e2e-<runId>-`: every page of the subtree must still start with it. */
  prefix: string
  /** E2E_BASE_URL (already PROD-guarded when the run starts). */
  baseUrl: string
  /** The page URL the API calls run from (`() => page.url()`), read again before every call. */
  liveUrl: () => string
  allowedHosts: string | undefined
}

export interface KbPurgeOutcome {
  /** `trashed`: the purge route is absent, cleanup stopped at the trash. */
  result: 'purged' | 'trashed'
  trashedCount: number
  purgedCount: number
}

/** One purge call deletes a slice of the batch; the web app stops at this many calls too. */
const PURGE_MAX_CALLS = 50

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

/** The run prefix must be `e2e-<runId>-`, with a closing dash, so it cannot match another run's pages. */
export function assertRunPrefix(prefix: string): void {
  if (!/^e2e-[A-Za-z0-9][A-Za-z0-9-]{3,39}-$/.test(prefix)) {
    throw new E2eGuardError(`Refusing the KB drill: "${prefix}" is not a full e2e run prefix (e2e-<runId>-).`)
  }
}

/** PROD guard on the host the calls really go to: the live page origin, then the configured base. */
export function assertLiveNonProd(ctx: Pick<KbPurgeContext, 'baseUrl' | 'liveUrl' | 'allowedHosts'>, what: string): void {
  assertNonProdHost(ctx.baseUrl, ctx.baseUrl, ctx.allowedHosts, what)
  assertNonProdHost(ctx.liveUrl(), ctx.baseUrl, ctx.allowedHosts, what)
}

const titlesOf = (items: unknown[]): unknown[] => items.map((item) => titleOf(item))

/**
 * Trashes a subtree of the personal space and, when the purge route exists, purges it (D-04, BR-02).
 * Refuses unless EVERY page of the subtree (read from the tree before the trash, and again from the
 * trash batch before the purge) still carries the run prefix. The PROD guard runs again right before
 * each purge call. A missing purge route (HTTP 404/405 on the first call) stops at the trash.
 */
export async function purgeKbSubtree(api: Pick<AppApi, 'call'>, rootId: string, ctx: KbPurgeContext): Promise<KbPurgeOutcome> {
  const guard = (): void => assertLiveNonProd(ctx, 'the KB purge')
  guard()
  assertRunPrefix(ctx.prefix)

  const root = await api.call('GET', `/api/kb/pages/${enc(rootId)}`)
  const tree = await api.call('GET', `/api/kb/spaces/~me/tree?parent=${enc(rootId)}&depth=8`)
  const spaceId = recordOf(root).space_id
  if (typeof spaceId !== 'string' || spaceId === '' || recordOf(tree).space_id !== spaceId) {
    throw new E2eGuardError(`Refusing to purge KB page ${rootId}: it is not in the personal space ~me.`)
  }
  const below = list(recordOf(tree).nodes)
  for (const [index, title] of [titleOf(root), ...titlesOf(below)].entries()) {
    assertOwnedByRun(title, ctx.prefix, index === 0 ? `KB page ${rootId}` : `KB page below ${rootId}`)
  }

  const deleted = await api.call('DELETE', `/api/kb/pages/${enc(rootId)}`)
  const batch = field(deleted, 'delete_batch_id', 'trash KB subtree')
  const trashedCount = Number(recordOf(deleted).deleted_count ?? below.length + 1)

  const trash = await api.call('GET', '/api/kb/spaces/~me/trash')
  const inBatch = list(recordOf(trash).items).filter((item) => recordOf(item).delete_batch_id === batch)
  if (inBatch.length === 0) throw new Error(`KB purge refused: the trash lists no page of batch ${batch}.`)
  for (const title of titlesOf(inBatch)) assertOwnedByRun(title, ctx.prefix, `trashed KB page of batch ${batch}`)

  let purgedCount = 0
  for (let call = 0; call < PURGE_MAX_CALLS; call += 1) {
    guard()
    let slice: unknown
    try {
      slice = await api.call('POST', `/api/kb/pages/${enc(rootId)}/purge`, { delete_batch_id: batch })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (call === 0 && /HTTP 405\b|HTTP 404\b(?!.*(KB_NOT_FOUND|not found))/i.test(message)) return { result: 'trashed', trashedCount, purgedCount }
      throw error
    }
    const purged = Number(recordOf(slice).purged_count ?? 0)
    purgedCount += purged
    if (recordOf(slice).remaining !== true) return { result: 'purged', trashedCount, purgedCount }
    if (purged === 0) break
  }
  throw new Error(`KB purge of batch ${batch} did not finish (${purgedCount} pages purged, some remain in the trash).`)
}

/** Minimal content that passes submit (non-empty, no open questions). */
export function smokeSpecContent(): string {
  return [
    `# E2E smoke spec (run ${e2eEnv().runId})`,
    '',
    'Created and cancelled by the Playwright smoke flows (apps/web/e2e).',
    '',
    '## Acceptance criteria',
    '- [AC-01] WHEN the smoke flow moves the task THE SYSTEM SHALL record the transition.',
  ].join('\n')
}
