// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { kbStrings } from '@/lib/kb-strings'

const FEATURES = [
  'shell',
  'tree',
  'editor',
  'attachments',
  'rail',
  'menus',
  'presence',
  'history',
  'trash',
  'search',
  'sidebar',
  'create',
  'personal',
]

describe('kb-strings', () => {
  it('index keys equal the feature file list', () => {
    const files = Object.keys(import.meta.glob('@/lib/kb-strings/*.ts'))
      .map((p) => p.split('/').pop()!.replace(/\.ts$/, ''))
      .sort()
    expect(Object.keys(kbStrings).sort()).toEqual([...files])
    expect(files).toEqual([...FEATURES].sort())
  })

  it('every feature export is a plain object', () => {
    for (const key of FEATURES) {
      expect(typeof (kbStrings as Record<string, unknown>)[key]).toBe('object')
    }
  })

  it('shell carries the not-found and unknown-user copy', () => {
    expect(kbStrings.shell.notFoundTitle).toBeTruthy()
    expect(kbStrings.shell.unknownUser).toBeTruthy()
    expect(kbStrings.shell.pageTitle).toBeTruthy()
  })
})
