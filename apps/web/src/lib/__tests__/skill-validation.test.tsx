import { describe, expect, it } from 'vitest'
import { canConfirmSkillImport, validationIssueLabel } from '../skill-validation'

describe('canonical skill validation presentation', () => {
  it('fails closed when the API response is absent', () => {
    expect(canConfirmSkillImport(undefined)).toBe(false)
  })
  it('blocks confirmation only for the API-authoritative invalid result and keeps actionable issue data', () => {
    const result = { contractVersion: '1.0' as const, valid: false, issues: [{ severity: 'error' as const, code: 'CANONICAL_SKILL_NAME_INVALID', path: 'SKILL.md', message: 'SKILL.md frontmatter name must use kebab-case' }] }
    expect(canConfirmSkillImport(result)).toBe(false)
    expect(validationIssueLabel(result.issues[0])).toContain('SKILL.md: CANONICAL_SKILL_NAME_INVALID')
  })
})
