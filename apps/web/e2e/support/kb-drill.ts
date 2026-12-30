import { field, list, type AppApi } from './app.ts'
import { assertLiveNonProd, assertRunPrefix, purgeKbSubtree, type KbPurgeContext, type KbPurgeOutcome } from './projects.ts'
import { assertOwnedByRun } from './safety.ts'

/**
 * Fixture of the KB drill-down flows (ALY-162): a six-level path (architecture › domains › billing ›
 * runbooks › incident › postmortem, D-05) with the QA-016 long-title siblings, an emoji title and a
 * right-to-left title, and one level of 150 rows (the children of `domains`, `billing` among them, so
 * Back has a scroll and a selection to restore). Created only in the personal space `~me`, only through
 * the API, with the run prefix on every title, idempotent per run id (BR-02). The plan is pure; the
 * seed and the cleanup take the API as a parameter so vitest drives them without a browser.
 */

export const KB_DRILL_SPACE = '~me'
export const KB_DRILL_LEVELS = ['architecture', 'domains', 'billing', 'runbooks', 'incident', 'postmortem'] as const
/** Rows of the bulk level (acceptance: at least 150). */
export const KB_DRILL_BULK_ROWS = 150
/** Index of `billing` in the bulk level: deep enough that the list must scroll to reach it. */
const BILLING_INDEX = 110

export interface PlannedPage {
  /** Stable key within the plan; `parentKey` points to another key (null: space root). */
  key: string
  parentKey: string | null
  title: string
  level: number
}

const LONG_PT = 'Procedimento de resposta a incidentes de cobrança recorrente com reconciliação manual dos lançamentos pendentes'
const LONG_EN = 'Quarterly architecture review notes covering the billing reconciliation pipeline and its retry semantics'

export function planKbDrill(prefix: string): PlannedPage[] {
  const withPrefix = (title: string): string => `${prefix}${title}`
  const pages: PlannedPage[] = []
  const add = (key: string, parentKey: string | null, title: string, level: number): void => {
    pages.push({ key, parentKey, title: withPrefix(title), level })
  }

  add('architecture', null, 'architecture', 1)
  add('domains', 'architecture', 'domains', 2)
  // Level 3: the bulk level. `billing` sits inside it, past the first screen.
  for (let index = 0, note = 1; index < KB_DRILL_BULK_ROWS; index += 1) {
    if (index === BILLING_INDEX) add('billing', 'domains', 'billing', 3)
    else {
      add(`note-${note}`, 'domains', `note-${String(note).padStart(3, '0')}`, 3)
      note += 1
    }
  }
  // Level 4: runbooks plus the long, emoji and right-to-left siblings (QA-016 shape).
  add('runbooks', 'billing', 'runbooks', 4)
  add('long-pt', 'billing', LONG_PT, 4)
  add('long-en', 'billing', LONG_EN, 4)
  add('emoji', 'billing', '🚨 Plantão e escalonamento', 4)
  add('rtl', 'billing', 'دليل الاستجابة للحوادث', 4)
  add('incident', 'runbooks', 'incident', 5)
  add('runbooks-long', 'runbooks', `${LONG_PT} — versão estendida para revisão trimestral`, 5)
  add('postmortem', 'incident', 'postmortem', 6)
  add('incident-long', 'incident', LONG_EN, 6)
  return pages
}

/** Everything the seed and the cleanup need besides the API. */
export interface KbDrillContext extends KbPurgeContext {
  /** Run id, written into the page bodies. */
  runId: string
}

type Api = Pick<AppApi, 'call'>

const enc = encodeURIComponent
const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

export interface KbDrillSeed {
  /** Page id by plan key. */
  ids: Record<string, string>
  /** Root of the whole fixture: purge this one. */
  rootId: string
  created: number
  reused: number
}

/**
 * Creates the fixture, reusing pages of the same run that already exist (same parent and title).
 * Refuses on PROD hosts. Any failure after the first create (a tree or page cap, a network error)
 * trashes and purges what was created, then throws a named message.
 */
export async function seedKbDrill(api: Api, ctx: KbDrillContext): Promise<KbDrillSeed> {
  assertLiveNonProd(ctx, 'the KB drill seed')
  assertRunPrefix(ctx.prefix)
  const plan = planKbDrill(ctx.prefix)
  for (const page of plan) assertOwnedByRun(page.title, ctx.prefix, `planned page ${page.key}`)

  const ids: Record<string, string> = {}
  let created = 0
  let reused = 0

  // Existing pages of this run: the root by title among the space roots, then its subtree.
  const existing = new Map<string, string>() // `${parentId}\u0000${title}` -> id
  const rootTitle = plan[0].title
  const roots = recordOf(await api.call('GET', `/api/kb/spaces/${KB_DRILL_SPACE}/tree?depth=1`)).nodes
  const rootNode = list(roots).find((node) => recordOf(node).title === rootTitle && recordOf(node).parent_id == null)
  if (rootNode) {
    const rootId = field(rootNode, 'id', 'existing KB drill root')
    existing.set(`\u0000${rootTitle}`, rootId)
    const below = recordOf(await api.call('GET', `/api/kb/spaces/${KB_DRILL_SPACE}/tree?parent=${enc(rootId)}&depth=8`)).nodes
    for (const node of list(below)) {
      const parent = recordOf(node).parent_id
      if (typeof parent === 'string') existing.set(`${parent}\u0000${String(recordOf(node).title)}`, field(node, 'id', 'existing KB page'))
    }
  }

  try {
    for (const page of plan) {
      const parentId = page.parentKey === null ? null : ids[page.parentKey]
      const known = existing.get(`${parentId ?? ''}\u0000${page.title}`)
      if (known) {
        ids[page.key] = known
        reused += 1
        continue
      }
      const result = await api.call('POST', '/api/kb/pages', {
        space: KB_DRILL_SPACE,
        parent: parentId,
        title: page.title,
        content_md: `Seeded by the KB drill e2e run ${ctx.runId}.`,
      })
      ids[page.key] = field(result, 'id', `create KB page ${page.key}`)
      created += 1
    }
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    const rootId = ids[plan[0].key]
    let cleanup = 'nothing to clean up'
    if (rootId) {
      try {
        const outcome = await purgeKbSubtree(api, rootId, ctx)
        cleanup = `cleaned up (${outcome.result})`
      } catch (cleanupError) {
        cleanup = `cleanup FAILED, remove pages starting with "${ctx.prefix}" by hand: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
      }
    }
    throw new Error(`KB drill seed stopped at ${Object.keys(ids).length}/${plan.length} pages (${cause}); ${cleanup}.`)
  }

  return { ids, rootId: ids[plan[0].key], created, reused }
}

/** Cleanup of a seed: trash, then purge when the route exists (BR-02, D-04). */
export function cleanupKbDrill(api: Api, seed: Pick<KbDrillSeed, 'rootId'>, ctx: KbDrillContext): Promise<KbPurgeOutcome> {
  return purgeKbSubtree(api, seed.rootId, ctx)
}
