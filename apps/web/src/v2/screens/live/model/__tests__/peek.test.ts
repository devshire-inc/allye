// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { makeLiveRun, makeLiveSnapshot, makeLiveSpec } from '@/test/fixtures/live'
import { RUN_SPEC_KEYS_MAX, runSpecKeys, sessionSpecs } from '../derive'
import { resolvePeekTarget, taskKeyOfSpec } from '../peek'

const task = (key: string) => ({ key, title: key, status: 'todo' as const, blocked: false, position: 0, dependsOn: [] })
const specs = [
  makeLiveSpec({ key: 'ALY-2', tasks: [task('ALY-2.1'), task('ALY-2.2')] }),
  makeLiveSpec({ key: 'SHOP-10', tasks: [task('SHOP-10.3')] }),
]

describe('resolvePeekTarget (ALY-259 BR-08)', () => {
  it('resolves a spec key in the snapshot', () => {
    expect(resolvePeekTarget('ALY-2', specs)).toEqual({ kind: 'spec', specKey: 'ALY-2' })
    expect(resolvePeekTarget('SHOP-10', specs)).toEqual({ kind: 'spec', specKey: 'SHOP-10' })
  })

  it('resolves a task key whose spec and task are in the snapshot', () => {
    expect(resolvePeekTarget('ALY-2.2', specs)).toEqual({ kind: 'task', specKey: 'ALY-2', taskKey: 'ALY-2.2' })
    expect(resolvePeekTarget('SHOP-10.3', specs)).toEqual({ kind: 'task', specKey: 'SHOP-10', taskKey: 'SHOP-10.3' })
  })

  it.each([
    ['a spec missing from the snapshot', 'ALY-9'],
    ['a task missing from its spec', 'ALY-2.9'],
    ['a task of a missing spec', 'ALY-9.1'],
    ['a lowercase key', 'aly-2'],
    ['a key with spaces', ' ALY-2'],
    ['markup', '<b>ALY-2</b>'],
    ['a path', '../ALY-2'],
    ['a prototype name', '__proto__'],
    ['an empty string', ''],
    ['a nested task key', 'ALY-2.1.1'],
  ])('returns null for %s', (_label, key) => {
    expect(resolvePeekTarget(key, specs)).toBeNull()
  })

  it('returns null with no specs or a spec without a tasks array', () => {
    expect(resolvePeekTarget('ALY-2', [])).toBeNull()
    expect(resolvePeekTarget('ALY-2.1', [{ ...specs[0], tasks: null as never }])).toBeNull()
  })
})

describe('runSpecKeys and sessionSpecs (ALY-259 BR-06, D-12, D-42; ALY-264 AC-06, D-01, D-17)', () => {
  it('uses specKeys in order, the bound spec key only when specKeys is absent', () => {
    expect(runSpecKeys(makeLiveRun({ specKeys: ['ALY-3', 'ALY-2'] }))).toEqual(['ALY-3', 'ALY-2'])
    expect(runSpecKeys(makeLiveRun())).toEqual(['ALY-2'])
    // An empty list is "no spec" (ALY-264 AC-06), never the binding.
    expect(runSpecKeys(makeLiveRun({ specKeys: [] }))).toEqual([])
  })

  it('is empty for a plain session and a hidden binding without specKeys', () => {
    expect(runSpecKeys(makeLiveRun({ binding: null }))).toEqual([])
    expect(runSpecKeys(makeLiveRun({ binding: { hidden: true } }))).toEqual([])
  })

  it('caps at 8, drops non-key values and repeats, and stays empty when none is left', () => {
    const many = Array.from({ length: 12 }, (_, i) => `ALY-${i + 10}`)
    expect(RUN_SPEC_KEYS_MAX).toBe(8)
    expect(runSpecKeys(makeLiveRun({ specKeys: many }))).toEqual(many.slice(0, 8))
    expect(runSpecKeys(makeLiveRun({ specKeys: ['ALY-3', '<b>', 'ALY-3', 'aly-4', 'ALY-3.1', 7 as never] }))).toEqual(['ALY-3'])
    expect(runSpecKeys(makeLiveRun({ specKeys: ['bad', '__proto__'] }))).toEqual([])
    // Not a list (the parser never lets one through): treated as absent, so the bound spec.
    expect(runSpecKeys(makeLiveRun({ specKeys: 'ALY-3' as never }))).toEqual(['ALY-2'])
  })

  it('never takes an unsafe bound key', () => {
    const run = makeLiveRun({ binding: { epic: null, spec: { key: 'ALY-2/../x', title: 'T' }, taskKey: null, source: 'x' } })
    expect(runSpecKeys(run)).toEqual([])
  })

  it('returns the readable specs in runSpecKeys order and skips missing ones', () => {
    const a = makeLiveSpec({ key: 'ALY-2' })
    const b = makeLiveSpec({ key: 'ALY-3' })
    const snapshot = makeLiveSnapshot({ specs: [a, b, makeLiveSpec({ key: 'ALY-4' })] })
    expect(sessionSpecs(snapshot, makeLiveRun({ specKeys: ['ALY-3', 'ALY-9', 'ALY-2'] }))).toEqual([b, a])
    expect(sessionSpecs(snapshot, makeLiveRun({ binding: null }))).toEqual([])
  })
})

// ALY-264.18 (OPT-04): the one guard of a task line (session tasks column, spec peek): a line opens only a task
// key of that spec; anything else is a plain line.
describe('taskKeyOfSpec (ALY-259 BR-08)', () => {
  it('returns a task key of the spec', () => {
    expect(taskKeyOfSpec('ALY-2.1', 'ALY-2')).toBe('ALY-2.1')
    expect(taskKeyOfSpec('SHOP-10.3', 'SHOP-10')).toBe('SHOP-10.3')
  })

  it('rejects a task of another spec, a prefix look-alike and a malformed key', () => {
    expect(taskKeyOfSpec('ALY-9.1', 'ALY-2')).toBeNull()
    expect(taskKeyOfSpec('ALY-21.1', 'ALY-2')).toBeNull()
    expect(taskKeyOfSpec('ALY-2', 'ALY-2')).toBeNull()
    for (const bad of ['<b>x</b>', 'ALY-2.1 ', 'javascript:ALY-2.1', '', 'constructor']) expect(taskKeyOfSpec(bad, 'ALY-2'), bad).toBeNull()
    expect(taskKeyOfSpec(null, 'ALY-2')).toBeNull()
    expect(taskKeyOfSpec(42, 'ALY-2')).toBeNull()
  })
})
