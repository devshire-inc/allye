// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { insertAnchorLine, markQuestionResolved } from '@/lib/projects/anchors'
import { parseAnchors, renderMarkdownWithAnchors } from '@/lib/markdown-anchors'

describe('insertAnchorLine', () => {
  it('appends a list item at the end of the matching section list', () => {
    const md = '# Spec\n\n## Acceptance criteria\n\n- [AC-01] one\n- [AC-02] two\n\n## Decisions\n\n- [D-01] x\n'
    const { markdown, line } = insertAnchorLine(md, 'AC', 'AC-03')
    expect(markdown).toBe('# Spec\n\n## Acceptance criteria\n\n- [AC-01] one\n- [AC-02] two\n- [AC-03] \n\n## Decisions\n\n- [D-01] x\n')
    expect(markdown.split('\n')[line]).toBe('- [AC-03] ')
    expect(parseAnchors(markdown).anchors.map((a) => a.anchor)).toContain('AC-03')
  })

  it('puts the item right under an empty section heading', () => {
    const { markdown } = insertAnchorLine('## Open questions\n\n## Other\ntext\n', 'Q', 'Q-01')
    expect(markdown).toBe('## Open questions\n\n- [Q-01] \n\n## Other\ntext\n')
  })

  it('creates the section when missing (and in an empty document)', () => {
    expect(insertAnchorLine('Intro text', 'BR', 'BR-01').markdown).toBe('Intro text\n\n## Business rules\n\n- [BR-01] \n')
    expect(insertAnchorLine('', 'AC', 'AC-01').markdown).toBe('## Acceptance criteria\n\n- [AC-01] \n')
  })

  it('ignores headings inside fenced code', () => {
    const md = '```\n## Acceptance criteria\n```\n'
    expect(insertAnchorLine(md, 'AC', 'AC-01').markdown).toBe('```\n## Acceptance criteria\n```\n\n## Acceptance criteria\n\n- [AC-01] \n')
  })
})

describe('resolved questions', () => {
  it('marks a question resolved once', () => {
    const md = '- [Q-01] Which SLA?\n- [Q-02] Other?\n'
    const once = markQuestionResolved(md, 'Q-01')
    expect(once).toBe('- [Q-01] (resolved) Which SLA?\n- [Q-02] Other?\n')
    expect(markQuestionResolved(once, 'Q-01')).toBe(once)
  })

  it('resolved questions are not open items', () => {
    const parsed = parseAnchors('- [Q-01] (resolved) Which SLA? → 5 min\n- [Q-02] Open?\n')
    expect(parsed.openItems.map((i) => i.anchor)).toEqual(['Q-02'])
    expect(parsed.anchors.find((a) => a.anchor === 'Q-01')?.resolved).toBe(true)
  })

  it('renders resolved anchors muted with a check and ids on clarification markers', () => {
    const html = renderMarkdownWithAnchors('- [Q-01] (resolved) yes\n\n[NEEDS CLARIFICATION] a\n\n[NEEDS CLARIFICATION] b', {
      resolved: new Set(['Q-01']),
    })
    expect(html).toContain('data-resolved="true"')
    expect(html).toContain('✓')
    expect(html).toContain('id="clarification-1"')
    expect(html).toContain('id="clarification-2"')
  })
})
