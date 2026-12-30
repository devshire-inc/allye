// @vitest-environment node
import { describe, expect, it } from 'vitest'

// NFR-03: static proof that Mermaid is only ever loaded through a dynamic
// import(), so it never lands in the main/KB entry chunk.

const sources = import.meta.glob('/src/**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

const STATIC_MERMAID_PATTERNS: RegExp[] = [
  /\bimport\s+(?:type\s+)?[\w*${}\s,]+?\s+from\s+['"]mermaid(?:\/[^'"]*)?['"]/,
  /\bimport\s+['"]mermaid(?:\/[^'"]*)?['"]/,
  /\bexport\s+(?:type\s+)?[\w*${}\s,]+?\s+from\s+['"]mermaid(?:\/[^'"]*)?['"]/,
  /\brequire\s*\(\s*['"]mermaid(?:\/[^'"]*)?['"]\s*\)/,
]

function hasStaticMermaidImport(source: string): boolean {
  return STATIC_MERMAID_PATTERNS.some((re) => re.test(source))
}

function isExcluded(path: string): boolean {
  return (
    path.includes('/__tests__/') ||
    /\.(test|spec)\.[tj]sx?$/.test(path) ||
    path.includes('/test/') ||
    path.includes('/__fixtures__/') ||
    path.includes('/fixtures/')
  )
}

const MERMAID_BLOCK = '/src/components/ui/mermaid-block.tsx'
const MARKDOWN_EDITOR = '/src/components/ui/markdown-editor-impl.tsx'

function isKbFile(path: string): boolean {
  return (
    path.startsWith('/src/components/kb/') ||
    /^\/src\/lib\/kb-[^/]+\.ts$/.test(path) ||
    path.startsWith('/src/lib/kb-strings/') ||
    /^\/src\/hooks\/use-kb[^/]*\.ts$/.test(path) ||
    /^\/src\/services\/kb[^/]*\.ts$/.test(path) ||
    /^\/src\/pages\/Kb[^/]*\.tsx$/.test(path) ||
    path === MERMAID_BLOCK ||
    path === MARKDOWN_EDITOR
  )
}

const productionSources = Object.entries(sources).filter(([path]) => !isExcluded(path))
const kbSources = productionSources.filter(([path]) => isKbFile(path))

describe('KB bundle: Mermaid is only loaded dynamically (NFR-03)', () => {
  it('regex self-test: detects static imports, ignores dynamic ones', () => {
    expect(hasStaticMermaidImport(`import mermaid from 'mermaid'`)).toBe(true)
    expect(hasStaticMermaidImport(`import { x } from "mermaid"`)).toBe(true)
    expect(hasStaticMermaidImport(`import type { Mermaid } from 'mermaid'`)).toBe(true)
    expect(hasStaticMermaidImport(`import * as m from 'mermaid'`)).toBe(true)
    expect(hasStaticMermaidImport(`import 'mermaid'`)).toBe(true)
    expect(hasStaticMermaidImport(`export { default } from 'mermaid'`)).toBe(true)
    expect(hasStaticMermaidImport(`export * from 'mermaid'`)).toBe(true)
    expect(hasStaticMermaidImport(`const m = require('mermaid')`)).toBe(true)

    expect(hasStaticMermaidImport(`const m = await import('mermaid')`)).toBe(false)
    expect(hasStaticMermaidImport(`mermaidPromise = import('mermaid').then((m) => m.default)`)).toBe(false)
    expect(hasStaticMermaidImport(`type Api = typeof import('mermaid').default`)).toBe(false)
    expect(hasStaticMermaidImport(`import { MermaidBlock } from '@/components/ui/mermaid-block'`)).toBe(false)
    expect(hasStaticMermaidImport(`import x from './mermaid-block'`)).toBe(false)
    expect(hasStaticMermaidImport(`export * from './mermaid-block'`)).toBe(false)
  })

  it('does not run vacuously: the glob matched the KB sources', () => {
    expect(kbSources.length).toBeGreaterThanOrEqual(30)
    expect(kbSources.some(([p]) => p === MERMAID_BLOCK)).toBe(true)
    expect(kbSources.some(([p]) => p === MARKDOWN_EDITOR)).toBe(true)
    expect(kbSources.some(([p]) => p.startsWith('/src/components/kb/'))).toBe(true)
    expect(kbSources.some(([p]) => p.startsWith('/src/lib/kb-strings/'))).toBe(true)
  })

  it('no KB source imports mermaid statically', () => {
    const offenders = kbSources.filter(([, src]) => hasStaticMermaidImport(src)).map(([p]) => p)
    expect(offenders).toEqual([])
  })

  it('no source in src imports mermaid statically (legacy callers go through mermaid-block)', () => {
    expect(productionSources.length).toBeGreaterThan(kbSources.length)
    const offenders = productionSources
      .filter(([path]) => path !== MERMAID_BLOCK)
      .filter(([, src]) => hasStaticMermaidImport(src))
      .map(([p]) => p)
    expect(offenders).toEqual([])
  })
})
