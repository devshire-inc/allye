// @vitest-environment node
// Unit tests of the v2 readiness loader (AC-10: a v2 flow is skipped only when its route group is not
// v2-ready). They drive the app's real registry with temporary `screens/<area>/routes.ts` fixtures.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { FLOW_GROUPS, loadV2Readiness, v2SkipReason } from './readiness.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SWITCH_DIR = path.resolve(HERE, '..', '..', 'src', 'v2', 'switch')
// Inside the app on purpose: vitest's jsdom transform does not load files outside the workspace (e.g.
// /tmp). The shared parent is git-ignored and skipped by tsconfig's `**` (dot directory); each run of
// this file works in its own temporary directory and removes only that one.
const FIXTURES_PARENT = path.join(HERE, '.readiness-fixtures')
mkdirSync(FIXTURES_PARENT, { recursive: true })
const RUN_DIR = mkdtempSync(path.join(FIXTURES_PARENT, 'run-'))

afterAll(() => {
  rmSync(RUN_DIR, { recursive: true, force: true })
})

/** A temporary screens directory: one `routes.ts` per area, next to a stub `Screen.tsx`. */
function screensDir(areas: Record<string, string>): string {
  const root = mkdtempSync(path.join(RUN_DIR, 'screens-'))
  for (const [area, source] of Object.entries(areas)) {
    mkdirSync(path.join(root, area))
    writeFileSync(path.join(root, area, 'routes.ts'), source)
    writeFileSync(path.join(root, area, 'Screen.tsx'), 'export default function Screen() {\n  return null\n}\n')
  }
  return root
}

const switchModule = (file: string): string => JSON.stringify(path.join(SWITCH_DIR, file))

/** routes.ts following the registry contract (src/v2/switch/registry.ts). */
const registering = (id: string): string => `
import { registerV2Screen } from ${switchModule('registry.ts')}
import { lazyScreen } from ${switchModule('lazyScreen.tsx')}
import { ROUTE_IDS } from ${switchModule('route-ids.ts')}

export function v2Registrations() {
  registerV2Screen(ROUTE_IDS.${id}, lazyScreen(() => import('./Screen.tsx'), { routeId: ROUTE_IDS.${id} }))
}
`

describe('loadV2Readiness', () => {
  it('makes the group of a registered area v2-ready and keeps every other group not ready', async () => {
    const readiness = await loadV2Readiness(screensDir({ kb: registering('kb') }))

    expect(Object.fromEntries(readiness)).toEqual({
      login: false,
      dashboard: false,
      project: false,
      kb: true,
      memories: false,
      settings: false,
    })
    expect(v2SkipReason('v2', readiness, 'kb')).toBeNull()
    expect(v2SkipReason('v2', readiness, 'project')).toBe('route group project is not v2-ready')
    expect(v2SkipReason('v1', readiness, 'project')).toBeNull()
  })

  it('gives every flow group its skip reason when no area registers a screen', async () => {
    const readiness = await loadV2Readiness(screensDir({}))

    expect(FLOW_GROUPS.map((group) => v2SkipReason('v2', readiness, group))).toEqual(
      FLOW_GROUPS.map((group) => `route group ${group} is not v2-ready`),
    )
  })

  it('reports a throwing area with its path and original message', async () => {
    const dir = screensDir({ broken: 'export function v2Registrations() {\n  throw new Error("boom in the broken area")\n}\n' })

    const failure = loadV2Readiness(dir)

    await expect(failure).rejects.toThrow(/^v2 readiness could not be computed: /)
    await expect(failure).rejects.toThrow(path.join(dir, 'broken', 'routes.ts'))
    await expect(failure).rejects.toThrow('boom in the broken area')
  })

  it('reports an area without v2Registrations()', async () => {
    const dir = screensDir({ empty: 'export const nothing = true\n' })

    await expect(loadV2Readiness(dir)).rejects.toThrow(
      `v2 readiness could not be computed: ${path.join(dir, 'empty', 'routes.ts')}: it must export v2Registrations()`,
    )
  })

  it('loads the app own screens and answers for every flow group', async () => {
    const readiness = await loadV2Readiness()

    expect([...readiness.keys()]).toEqual([...FLOW_GROUPS])
  })
})
