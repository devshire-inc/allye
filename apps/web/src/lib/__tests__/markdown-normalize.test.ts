// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { normalizeMarkdown, sameMarkdown } from '@/lib/markdown-normalize'

describe('normalizeMarkdown', () => {
  it('normalizes line endings, trailing spaces and surrounding newlines', () => {
    expect(normalizeMarkdown('\r\n# T  \r\n\r\n- a\t\r\n\n\n')).toBe('# T\n\n- a')
    expect(normalizeMarkdown('a\rb')).toBe('a\nb')
  })

  it('keeps inner blank lines and indentation', () => {
    expect(normalizeMarkdown('- a\n\n  - b\n')).toBe('- a\n\n  - b')
  })

  it('handles empty values', () => {
    expect(normalizeMarkdown(null)).toBe('')
    expect(normalizeMarkdown(undefined)).toBe('')
    expect(normalizeMarkdown('\n\n')).toBe('')
  })

  it('compares markdown ignoring formatting-only differences', () => {
    expect(sameMarkdown('# T\n', '# T')).toBe(true)
    expect(sameMarkdown('# T', '# U')).toBe(false)
    expect(sameMarkdown(null, '')).toBe(true)
  })
})
