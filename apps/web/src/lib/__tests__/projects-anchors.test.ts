// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { anchorTasksMap, coverageSummary, nextAnchorId } from '@/lib/projects/anchors'
import { anchorHref, specPath } from '@/lib/projects/routes'
import type { SpecAnchor } from '@/types/projects.types'

const anchor = (id: string, extra: Partial<SpecAnchor> = {}): SpecAnchor => ({
  anchor: id,
  kind: id.split('-')[0] as SpecAnchor['kind'],
  text: id,
  deprecated: false,
  version: 1,
  referenced_by: [],
  ...extra,
})

describe('nextAnchorId', () => {
  it('uses max + 1 with two digits, never reusing deprecated ids', () => {
    expect(nextAnchorId('AC', '- [AC-01] a\n- [AC-04] b')).toBe('AC-05')
    expect(nextAnchorId('AC', '- [AC-01] a', ['AC-09'])).toBe('AC-10')
    expect(nextAnchorId('BR', '')).toBe('BR-01')
    expect(nextAnchorId('D', '- [D-99] x')).toBe('D-100')
    expect(nextAnchorId('NFR', '- [AC-07] other kind')).toBe('NFR-01')
  })
})

describe('anchorTasksMap', () => {
  it('merges referenced_by, coverage and task refs with titles/status', () => {
    const map = anchorTasksMap(
      [anchor('AC-01', { referenced_by: ['ALY-1.1'] }), anchor('AC-02')],
      { covered: [{ anchor: 'AC-01', text: '', task_keys: ['ALY-1.2'] }], uncovered: [], tasks_without_refs: [], deprecated_refs: [] },
      [
        { key: 'ALY-1.1', title: 'One', status: 'done', refs: ['AC-01'] },
        { key: 'ALY-1.3', title: 'Three', status: 'todo', refs: ['AC-02'] },
      ],
    )
    expect(map.get('AC-01')).toEqual([{ key: 'ALY-1.1', title: 'One', status: 'done' }, { key: 'ALY-1.2' }])
    expect(map.get('AC-02')).toEqual([{ key: 'ALY-1.3', title: 'Three', status: 'todo' }])
    expect(map.get('AC-09')).toBeUndefined()
  })
})

describe('coverageSummary', () => {
  it('counts acceptance criteria only', () => {
    expect(
      coverageSummary({
        covered: [{ anchor: 'AC-01', text: '', task_keys: ['x'] }, { anchor: 'BR-01', text: '', task_keys: ['x'] }],
        uncovered: [{ anchor: 'AC-02', text: '' }],
        tasks_without_refs: [],
        deprecated_refs: [],
      }),
    ).toEqual({ covered: 1, total: 2, uncovered: ['AC-02'] })
    expect(coverageSummary(undefined)).toBeNull()
  })
})

describe('anchor links', () => {
  it('uses #ID on the web and ?anchor=ID on desktop', () => {
    expect(anchorHref('AC-03', false)).toBe('#AC-03')
    expect(anchorHref('AC-03', true)).toBe('?anchor=AC-03')
    expect(specPath('ALY', 'ALY-7', 'AC-03', true)).toBe('/projects/ALY/specs/ALY-7?anchor=AC-03')
  })
})
