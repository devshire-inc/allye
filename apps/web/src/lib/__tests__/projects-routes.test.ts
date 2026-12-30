import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/desktop', () => ({ isDesktop: () => false }))

import { epicPath, projectPath, projectsPath, specPath, taskSearch } from '@/lib/projects/routes'

describe('projects routes', () => {
  it('builds list and project paths', () => {
    expect(projectsPath()).toBe('/projects')
    expect(projectPath('ALY')).toBe('/projects/ALY')
    expect(projectPath('ALY', 'specs')).toBe('/projects/ALY/specs')
  })

  it('adds search params, skipping empty values', () => {
    expect(projectPath('ALY', 'tasks', { spec: 'ALY-7', view: undefined, epic: '' })).toBe('/projects/ALY/tasks?spec=ALY-7')
  })

  it('builds epic paths', () => {
    expect(epicPath('ALY', 'ALY-E1')).toBe('/projects/ALY/epics/ALY-E1')
  })

  it('uses #anchor on the web', () => {
    expect(specPath('ALY', 'ALY-7')).toBe('/projects/ALY/specs/ALY-7')
    expect(specPath('ALY', 'ALY-7', 'AC-03')).toBe('/projects/ALY/specs/ALY-7#AC-03')
  })

  it('uses ?anchor= on desktop (HashRouter)', () => {
    expect(specPath('ALY', 'ALY-7', 'AC-03', true)).toBe('/projects/ALY/specs/ALY-7?anchor=AC-03')
  })

  it('builds the task drawer search', () => {
    expect(taskSearch('ALY-7.3')).toBe('?task=ALY-7.3')
  })
})
