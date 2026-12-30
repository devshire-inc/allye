// @vitest-environment node
import { describe, expect, it } from 'vitest'
import fixture from './fixtures/canonical-skills.json'
import { canConfirmSkillImport, type ValidationResult, type ValidationSeverity } from '../skill-validation'

describe('canonical fixture semantic presentation contract', () => {
  it.each(fixture.cases)('consumes API semantic result for $id', (testCase) => {
    const result: ValidationResult = {
      contractVersion: '1.0', valid: testCase.valid,
      issues: testCase.issues.map((issue) => ({ ...issue, severity: issue.severity as ValidationSeverity, message: 'API-owned' })),
    }
    expect(canConfirmSkillImport(result)).toBe(testCase.valid)
    expect(result.issues.map(({ severity, code, path }) => ({ severity, code, path })))
      .toEqual(testCase.issues)
  })
})
