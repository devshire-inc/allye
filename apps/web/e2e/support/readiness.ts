import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * v2 readiness of the route groups the smoke flows target (AC-10: with E2E_UI=v2 a flow is skipped
 * only when its target route group is not v2-ready).
 *
 * The answer comes from the app itself, not from a list kept here: this module loads the app's own
 * switch registry (`src/v2/switch/registry.ts`) and route ids, feeds the registry every
 * `src/v2/screens/<area>/routes.ts` (the files its `import.meta.glob` discovers in the app, which Node
 * does not have) through the registry's test seam, and asks `isV2Ready(id)`. Readiness is therefore
 * that of the checked-out code: run the suite from the commit deployed on the target host.
 *
 * The app modules are imported by computed path on purpose: `tsconfig.node.json` (which typechecks
 * e2e/) has no `@v2/*` paths, so the shapes used here are declared and checked at runtime below.
 *
 * Errors name the area and keep the original message: under Node the registry's DEV check reads
 * `import.meta.env.DEV`, which does not exist there, so a failing area would otherwise surface as
 * "Cannot read properties of undefined (reading 'DEV')".
 */

/** Route ids (ROUTE_IDS values) the flows target; checked against the app's ROUTE_IDS on load. */
export type FlowGroup = 'login' | 'dashboard' | 'project' | 'kb' | 'memories' | 'settings'

export const FLOW_GROUPS: readonly FlowGroup[] = ['login', 'dashboard', 'project', 'kb', 'memories', 'settings']

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SWITCH_DIR = path.join(WEB_ROOT, 'src', 'v2', 'switch')
const SCREENS_DIR = path.join(WEB_ROOT, 'src', 'v2', 'screens')

interface RegistryApi {
  isV2Ready: (id: string) => boolean
  setAreaModules: (modules: Record<string, object>) => void
}

interface Area {
  /** Key the registry's glob would use: `../screens/<area>/routes.ts`. */
  key: string
  file: string
  module: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof Reflect.get(value, 'then') === 'function'

/** The error of a failed readiness computation: where it failed and the original message. */
function readinessError(where: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause)
  return new Error(`v2 readiness could not be computed: ${where}: ${message}`, { cause })
}

async function importFile(file: string): Promise<Record<string, unknown>> {
  let loaded: unknown
  try {
    loaded = await import(pathToFileURL(file).href)
  } catch (error) {
    throw readinessError(file, error)
  }
  if (!isRecord(loaded)) throw readinessError(file, new Error('it did not load as a module'))
  return loaded
}

function functionAt(source: unknown, key: string, file: string): (...args: unknown[]) => unknown {
  const fn = isRecord(source) ? source[key] : undefined
  if (typeof fn !== 'function') throw readinessError(file, new Error(`it no longer exports ${key}()`))
  return (...args: unknown[]) => fn.apply(source, args)
}

async function loadRegistry(): Promise<RegistryApi> {
  const file = path.join(SWITCH_DIR, 'registry.ts')
  const registry = await importFile(file)
  const isV2Ready = functionAt(registry, 'isV2Ready', file)
  const setAreaModules = functionAt(registry.v2RegistryInternals, 'setAreaModules', file)
  return {
    isV2Ready: (id) => isV2Ready(id) === true,
    setAreaModules: (modules) => {
      setAreaModules(modules)
    },
  }
}

/** Every `<screensDir>/<area>/routes.ts`, in the registry's order. */
async function loadAreas(screensDir: string): Promise<Area[]> {
  const names = readdirSync(screensDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const areas: Area[] = []
  for (const name of names) {
    const file = path.join(screensDir, name, 'routes.ts')
    if (existsSync(file)) areas.push({ key: `../screens/${name}/routes.ts`, file, module: await importFile(file) })
  }
  return areas
}

/**
 * Wraps each area's `v2Registrations()` so the first failure is recorded with its file before the
 * registry handles it (the registry itself is unchanged: it still runs every area in one pass).
 */
function recordingAreas(areas: Area[], failure: { file?: string; error?: unknown }): Record<string, object> {
  const modules: Record<string, object> = {}
  for (const area of areas) {
    const register = area.module.v2Registrations
    if (typeof register !== 'function') throw readinessError(area.file, new Error('it must export v2Registrations()'))
    const fail = (error: unknown) => {
      if (failure.file === undefined) Object.assign(failure, { file: area.file, error })
    }
    modules[area.key] = {
      v2Registrations: (): unknown => {
        try {
          const result: unknown = register.call(area.module)
          if (isThenable(result)) fail(new Error('v2Registrations() must be synchronous'))
          return result
        } catch (error) {
          fail(error)
          throw error
        }
      },
    }
  }
  return modules
}

/**
 * Readiness of each flow group, from the app's registry and route ids. `screensDir` defaults to the
 * app's `src/v2/screens`; another directory is only for the unit tests of this loader.
 */
export async function loadV2Readiness(screensDir: string = SCREENS_DIR): Promise<ReadonlyMap<FlowGroup, boolean>> {
  const routeIdsFile = path.join(SWITCH_DIR, 'route-ids.ts')
  const isRouteId = functionAt(await importFile(routeIdsFile), 'isRouteId', routeIdsFile)
  const unknown = FLOW_GROUPS.filter((id) => isRouteId(id) !== true)
  if (unknown.length > 0) throw readinessError(routeIdsFile, new Error(`not ROUTE_IDS values: ${unknown.join(', ')}`))

  const registry = await loadRegistry()
  const failure: { file?: string; error?: unknown } = {}
  const modules = recordingAreas(await loadAreas(screensDir), failure)
  try {
    registry.setAreaModules(modules)
    return new Map(FLOW_GROUPS.map((id) => [id, registry.isV2Ready(id)]))
  } catch (error) {
    throw readinessError(failure.file ?? path.join(SWITCH_DIR, 'registry.ts'), failure.error ?? error)
  }
}

/** Skip reason of a flow for the given UI version, or null when the flow runs. */
export function v2SkipReason(
  ui: 'v1' | 'v2',
  readiness: ReadonlyMap<FlowGroup, boolean> | null,
  group: FlowGroup,
): string | null {
  if (ui !== 'v2') return null
  return readiness?.get(group) === true ? null : `route group ${group} is not v2-ready`
}
