import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, screen } from '@testing-library/react'
import { createElement, lazy, memo } from 'react'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lazyScreen } from '@v2/switch/lazyScreen'
import { UiRoute } from '@v2/switch/UiRoute'
import * as registryModule from '@v2/switch/registry'
import {
  getV2Screen,
  isV2Ready,
  registerV2Screen,
  v2RegistryInternals,
  type V2RoutesModule,
  type V2Screen,
} from '@v2/switch/registry'
import { ROUTE_IDS, type RouteId } from '@v2/switch/route-ids'

const SWITCH_DIR = resolve(__dirname, '..')
const SCREENS_DIR = resolve(SWITCH_DIR, '../screens')
const Screen = () => null
const unknownId = 'nope' as string
const area = (v2Registrations: () => void): V2RoutesModule => ({ v2Registrations })
/** Registrations are legal only during discovery: tests register through one area module. */
const withArea = (v2Registrations: () => void) =>
  v2RegistryInternals.setAreaModules({ '../screens/test/routes.ts': area(v2Registrations) })
const LATE = 'registerV2Screen must be called synchronously inside v2Registrations()'

beforeEach(() => v2RegistryInternals.reset())

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('registerV2Screen', () => {
  it('rejects ids that are not in ROUTE_IDS (AC-14)', () => {
    withArea(() => registerV2Screen(unknownId as RouteId, Screen))
    expect(() => isV2Ready(ROUTE_IDS.todos)).toThrow(/unknown route id "nope"/)
  })

  it('is v2-ready only for registered ids, per route id or route group', () => {
    withArea(() => registerV2Screen(ROUTE_IDS.memories, Screen))
    expect(isV2Ready(ROUTE_IDS.memories)).toBe(true)
    expect(getV2Screen(ROUTE_IDS.memories)).toBe(Screen)
    expect(isV2Ready(ROUTE_IDS.team)).toBe(false)
    expect(getV2Screen(ROUTE_IDS.team)).toBeUndefined()
    expect(isV2Ready(unknownId as RouteId)).toBe(false)
  })

  it('rejects a second, different screen for the same id', () => {
    withArea(() => {
      registerV2Screen(ROUTE_IDS.todos, Screen)
      registerV2Screen(ROUTE_IDS.todos, () => null)
    })
    expect(() => isV2Ready(ROUTE_IDS.todos)).toThrow(/"todos" is already registered/)
  })

  it('accepts the identical screen again (re-run registrations are idempotent)', () => {
    withArea(() => {
      registerV2Screen(ROUTE_IDS.todos, Screen)
      registerV2Screen(ROUTE_IDS.todos, Screen)
    })
    expect(getV2Screen(ROUTE_IDS.todos)).toBe(Screen)
  })

  it('accepts function components and React element types (lazy, memo), and rejects anything else', () => {
    const Lazy = lazy(async () => ({ default: Screen }))
    const Memo = memo(Screen)
    withArea(() => {
      registerV2Screen(ROUTE_IDS.team, Lazy)
      registerV2Screen(ROUTE_IDS.settings, Memo)
    })
    expect(getV2Screen(ROUTE_IDS.team)).toBe(Lazy)
    expect(getV2Screen(ROUTE_IDS.settings)).toBe(Memo)
    for (const notAComponent of [null, undefined, 'Screen', 42, true, {}, { render: Screen }]) {
      withArea(() => registerV2Screen(ROUTE_IDS.skills, notAComponent as unknown as V2Screen))
      expect(() => isV2Ready(ROUTE_IDS.skills)).toThrow(/"skills" is not a component/)
    }
  })

  it('in DEV, throws when called outside a discovery pass (a direct call)', () => {
    expect(() => registerV2Screen(ROUTE_IDS.todos, Screen)).toThrow(LATE)
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
  })

  it('in DEV, throws for a direct call before the first read (discovery pending, nothing loaded yet)', () => {
    v2RegistryInternals.setAreaModules({})
    expect(() => registerV2Screen(ROUTE_IDS.todos, Screen)).toThrow(LATE)
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
  })

  it('in DEV, rejects a late registration from an unawaited promise in a sync v2Registrations', async () => {
    let late: Promise<void> | undefined
    withArea(() => {
      late = Promise.resolve().then(() => registerV2Screen(ROUTE_IDS.todos, Screen))
    })
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
    await expect(late).rejects.toThrow(LATE)
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
  })

  it('in production, logs late registrations once and ignores them, keeping the synchronous ones', async () => {
    vi.stubEnv('DEV', false)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    withArea(() => {
      registerV2Screen(ROUTE_IDS.team, Screen)
      void Promise.resolve().then(() => {
        registerV2Screen(ROUTE_IDS.todos, Screen)
        registerV2Screen(ROUTE_IDS.skills, Screen)
      })
    })
    expect(isV2Ready(ROUTE_IDS.team)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
    expect(isV2Ready(ROUTE_IDS.skills)).toBe(false)
    expect(isV2Ready(ROUTE_IDS.team)).toBe(true)
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).toContain('"todos"')
  })
})

describe('route id of a lazyScreen', () => {
  /** A lazy screen built for `routeId` (its loader never runs here). */
  const builtFor = (routeId: RouteId) => lazyScreen(async () => ({ default: Screen }), { routeId })

  it('registers a lazyScreen under the route id it was built for', () => {
    const TodosV2 = builtFor(ROUTE_IDS.todos)
    withArea(() => registerV2Screen(ROUTE_IDS.todos, TodosV2))
    expect(getV2Screen(ROUTE_IDS.todos)).toBe(TodosV2)
  })

  it('in DEV, throws when a lazyScreen built for another route id is registered', () => {
    withArea(() => registerV2Screen(ROUTE_IDS.team, builtFor(ROUTE_IDS.todos)))
    expect(() => isV2Ready(ROUTE_IDS.team)).toThrow(/"team".*built for "todos"/)
  })

  it('in production, logs a mismatch once and ignores only that registration', () => {
    vi.stubEnv('DEV', false)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const SkillsV2 = builtFor(ROUTE_IDS.skills)
    withArea(() => {
      registerV2Screen(ROUTE_IDS.team, builtFor(ROUTE_IDS.todos))
      registerV2Screen(ROUTE_IDS.skills, SkillsV2)
    })
    expect(isV2Ready(ROUTE_IDS.team)).toBe(false)
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
    expect(getV2Screen(ROUTE_IDS.skills)).toBe(SkillsV2)
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).toMatch(/"team".*built for "todos"/)
  })
})

describe('area discovery (screens/*/routes.ts)', () => {
  it('runs v2Registrations() of every area on first read', () => {
    v2RegistryInternals.setAreaModules({
      '../screens/todos/routes.ts': area(() => registerV2Screen(ROUTE_IDS.todos, Screen)),
      '../screens/team/routes.ts': area(() => registerV2Screen(ROUTE_IDS.team, Screen)),
    })
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(true)
    expect(isV2Ready(ROUTE_IDS.team)).toBe(true)
    expect(isV2Ready(ROUTE_IDS.skills)).toBe(false)
  })

  it('accepts zero areas', () => {
    v2RegistryInternals.setAreaModules({})
    expect(isV2Ready(ROUTE_IDS.dashboard)).toBe(false)
  })

  it('rejects an area that registers an unknown id or exports no v2Registrations', () => {
    v2RegistryInternals.setAreaModules({
      '../screens/x/routes.ts': area(() => registerV2Screen(unknownId as RouteId, Screen)),
    })
    expect(() => isV2Ready(ROUTE_IDS.todos)).toThrow(/unknown route id/)
    v2RegistryInternals.setAreaModules({ '../screens/y/routes.ts': {} })
    expect(() => isV2Ready(ROUTE_IDS.todos)).toThrow('../screens/y/routes.ts must export v2Registrations()')
  })

  it('in DEV, throws on every read while an area is broken and keeps no partial registry', () => {
    v2RegistryInternals.setAreaModules({
      // A new component on every run: a kept partial registry would fail with "already registered".
      '../screens/a/routes.ts': area(() => registerV2Screen(ROUTE_IDS.todos, () => null)),
      '../screens/b/routes.ts': area(() => {
        throw new Error('boom')
      }),
    })
    expect(() => isV2Ready(ROUTE_IDS.todos)).toThrow('boom')
    expect(() => getV2Screen(ROUTE_IDS.todos)).toThrow('boom')
  })

  it('in production, logs the failing area once, clears every registration and shows the reload state everywhere', () => {
    vi.stubEnv('DEV', false)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    v2RegistryInternals.setAreaModules({
      '../screens/a/routes.ts': area(() => registerV2Screen(ROUTE_IDS.todos, Screen)),
      '../screens/b/routes.ts': area(() => {
        throw new Error('boom')
      }),
    })
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
    expect(getV2Screen(ROUTE_IDS.todos)).toBeUndefined()
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).toContain('../screens/b/routes.ts')
    // Every route then shows the reload state instead of a blank page.
    render(createElement(UiRoute, { id: ROUTE_IDS.todos }))
    expect(screen.getByRole('alert')).toHaveTextContent('This screen could not be loaded.')
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  })

  it('in DEV, rejects an async v2Registrations (registration must be synchronous)', () => {
    v2RegistryInternals.setAreaModules({
      '../screens/a/routes.ts': area(async () => registerV2Screen(ROUTE_IDS.todos, Screen)),
    })
    expect(() => isV2Ready(ROUTE_IDS.todos)).toThrow(
      '../screens/a/routes.ts: v2Registrations() must be synchronous',
    )
  })

  it('in production, an async v2Registrations is logged once, never registers late and never rejects unhandled', async () => {
    vi.stubEnv('DEV', false)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    v2RegistryInternals.setAreaModules({
      '../screens/a/routes.ts': area(async () => {
        await Promise.resolve()
        registerV2Screen(ROUTE_IDS.todos, Screen)
        throw new Error('late boom')
      }),
    })
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(false)
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][1])).toContain('v2Registrations() must be synchronous')
  })

  it('guards re-entrant reads during discovery', () => {
    let duringDiscovery: boolean | undefined
    v2RegistryInternals.setAreaModules({
      '../screens/a/routes.ts': area(() => {
        duringDiscovery = isV2Ready(ROUTE_IDS.todos)
        registerV2Screen(ROUTE_IDS.todos, Screen)
      }),
    })
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(true)
    expect(duringDiscovery).toBe(false)
  })

  it('finds a registered v2 screen for todos through the real glob (readiness, ALY-150 AC-11)', async () => {
    vi.resetModules()
    const fresh = await import('@v2/switch/registry')
    expect(fresh.isV2Ready(ROUTE_IDS.todos)).toBe(true)
    expect(fresh.getV2Screen(ROUTE_IDS.todos)).toBeDefined()
  })

  it('boots a fresh registry (vi.resetModules) through the real ../screens/*/routes.ts glob without throwing', async () => {
    vi.resetModules()
    const fresh = await import('@v2/switch/registry')
    expect(() => Object.values(ROUTE_IDS).map((id) => fresh.isV2Ready(id))).not.toThrow()
  })
})

/** The only modules a routes.ts may import values from (side-effect imports included). */
const AREA_VALUE_IMPORTS = ['@v2/switch', '@v2/switch/registry', '@v2/switch/route-ids', '@v2/switch/lazyScreen']

/**
 * Contract of `screens/<area>/routes.ts`, an allow-list of its top level: imports, type
 * aliases, interfaces and function declarations; a synchronous `export function v2Registrations()`
 * (no async, no generator: it would register late) is required and is the only export. Any module-level code would run inside the registry <-> routes.ts import cycle
 * of the eager glob, before the registry is initialized, and crash the boot (in production too, where
 * the v2Registrations() fallback cannot catch it). Value imports come only from AREA_VALUE_IMPORTS:
 * any other statically imported module runs at boot and lands in the initial chunk, so screens are
 * reachable only through `import()` inside v2Registrations() (NFR-01, AC-12); `import type` is free.
 */
function areaContractErrors(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const has = (s: ts.Statement, kind: ts.SyntaxKind) =>
    ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === kind)
  const lineOf = (s: ts.Statement) => file.getLineAndCharacterOfPosition(s.getStart()).line + 1
  const errors: string[] = []
  let registrations = false
  for (const s of file.statements) {
    if (ts.isImportDeclaration(s)) {
      const from = ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : ''
      if (!s.importClause?.isTypeOnly && !AREA_VALUE_IMPORTS.includes(from)) {
        errors.push(
          `${path}:${lineOf(s)}: value imports only from @v2/switch (registry, route-ids, lazyScreen); use import type, or import() inside v2Registrations(): ${s.getText()}`,
        )
      }
      continue
    }
    if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) continue
    if (ts.isFunctionDeclaration(s) && s.body && !has(s, ts.SyntaxKind.DefaultKeyword)) {
      if (!has(s, ts.SyntaxKind.ExportKeyword)) continue
      if (s.name?.text === 'v2Registrations') {
        registrations = true
        if (has(s, ts.SyntaxKind.AsyncKeyword) || s.asteriskToken) {
          errors.push(`${path}:${lineOf(s)}: v2Registrations() must be synchronous (no async, no generator)`)
        }
        continue
      }
    }
    errors.push(
      `${path}:${lineOf(s)}: module-level code is not allowed in routes.ts (only imports, types, function declarations; export only v2Registrations): ${s.getText().replace(/\s+/g, ' ').slice(0, 60)}`,
    )
  }
  return registrations ? errors : [`${path} must export function v2Registrations()`, ...errors]
}

const at = (path: string, line: number, message: string) =>
  expect.stringMatching(new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:${line}: ${message}`))
const moduleLevel = (path: string, line: number) => at(path, line, 'module-level code')
const valueImport = (path: string, line: number) => at(path, line, 'value imports only from @v2/switch')
const notSync = (path: string, line: number) => at(path, line, 'v2Registrations\\(\\) must be synchronous')

describe('area routes.ts contract', () => {
  it('holds for every real src/v2/screens/<area>/routes.ts', () => {
    const files = readdirSync(SCREENS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => resolve(SCREENS_DIR, d.name, 'routes.ts'))
      .filter((f) => existsSync(f))
    expect(files.flatMap((f) => areaContractErrors(f, readFileSync(f, 'utf8')))).toEqual([])
  })

  it('allows only imports, types and function declarations at the top level', () => {
    const helper = `import type { ComponentType } from 'react'
import { registerV2Screen } from '@v2/switch/registry'
type Loader = () => Promise<{ default: ComponentType }>
interface Entry { id: RouteId; load: Loader }
function register({ id, load }: Entry) {
  registerV2Screen(id, lazyScreen(load, { routeId: id }))
}
export function v2Registrations() {
  register({ id: ROUTE_IDS.todos, load: () => import('./TodosScreen') })
}`
    expect(areaContractErrors('helper.ts', helper)).toEqual([])
  })

  it('allows type-only imports from anywhere and value imports from the switch modules', () => {
    const imports = `import type { TodosScreenProps } from './TodosScreen'
import type { ButtonProps } from '@v2/ui'
import { ROUTE_IDS } from '@v2/switch'
import { registerV2Screen } from '@v2/switch/registry'
import { ROUTE_IDS as IDS } from '@v2/switch/route-ids'
import { lazyScreen } from '@v2/switch/lazyScreen'
export function v2Registrations() {
  registerV2Screen(IDS.todos, lazyScreen(() => import('./TodosScreen'), { routeId: IDS.todos }))
}`
    expect(areaContractErrors('imports.ts', imports)).toEqual([])
  })

  it.each([
    [
      'a top-level call',
      'top.ts',
      `import { registerV2Screen } from '@v2/switch/registry'
registerV2Screen(ROUTE_IDS.todos, lazyScreen(() => import('./TodosScreen'), { routeId: ROUTE_IDS.todos }))`,
      ['top.ts must export function v2Registrations()', moduleLevel('top.ts', 2)],
    ],
    [
      'an aliased top-level call',
      'alias.ts',
      `import { registerV2Screen as reg } from '@v2/switch/registry'
export function v2Registrations() {}
reg(ROUTE_IDS.todos, Screen)`,
      [moduleLevel('alias.ts', 3)],
    ],
    [
      'a self-invoked v2Registrations',
      'self.ts',
      `export function v2Registrations() {
  registerV2Screen(ROUTE_IDS.todos, Screen)
}
v2Registrations()`,
      [moduleLevel('self.ts', 4)],
    ],
    [
      'a top-level const with a call',
      'const.ts',
      `import { isV2Ready } from '@v2/switch/registry'
export const ready = isV2Ready(ROUTE_IDS.todos)
export function v2Registrations() {}`,
      [moduleLevel('const.ts', 2)],
    ],
    [
      'an arrow-function v2Registrations',
      'arrow.ts',
      `export const v2Registrations = () => registerV2Screen(ROUTE_IDS.todos, Screen)`,
      ['arrow.ts must export function v2Registrations()', moduleLevel('arrow.ts', 1)],
    ],
    [
      'an async v2Registrations',
      'async.ts',
      `import { registerV2Screen } from '@v2/switch/registry'
export async function v2Registrations() {
  registerV2Screen(ROUTE_IDS.todos, lazyScreen(() => import('./TodosScreen'), { routeId: ROUTE_IDS.todos }))
}`,
      [notSync('async.ts', 2)],
    ],
    [
      'a generator v2Registrations',
      'generator.ts',
      `export function* v2Registrations() {}`,
      [notSync('generator.ts', 1)],
    ],
    [
      'a side-effect import',
      'side.ts',
      `import './TodosScreen'
export function v2Registrations() {}`,
      [valueImport('side.ts', 1)],
    ],
    [
      'a value import of a screen component (it would land in the initial chunk)',
      'screen.ts',
      `import { registerV2Screen } from '@v2/switch/registry'
import { TodosScreen } from './TodosScreen'
export function v2Registrations() {
  registerV2Screen(ROUTE_IDS.todos, TodosScreen)
}`,
      [valueImport('screen.ts', 2)],
    ],
    [
      'a value import from another v2 layer',
      'layer.ts',
      `import { Button } from '@v2/ui'
export function v2Registrations() {}`,
      [valueImport('layer.ts', 1)],
    ],
  ])('flags %s', (_name, path, source, expected) => {
    expect(areaContractErrors(path, source)).toEqual(expected)
  })
})

describe('registry module', () => {
  it('exports only the public API plus the internal test seam', () => {
    expect(Object.keys(registryModule).sort()).toEqual([
      'getV2Screen',
      'isV2Ready',
      'registerV2Screen',
      'v2RegistryInternals',
    ])
  })

  it('discovers ../screens/*/routes.ts, which resolves to src/v2/screens', () => {
    const source = readFileSync(resolve(SWITCH_DIR, 'registry.ts'), 'utf8')
    const globs = [...source.matchAll(/import\.meta\.glob(?:<[^>]*>)?\(\s*'([^']+)'/g)].map((m) => m[1])
    expect(globs).toEqual(['../screens/*/routes.ts'])
    expect(statSync(SCREENS_DIR).isDirectory()).toBe(true)
  })
})
