export type ValidationSeverity = 'error' | 'warning'

export interface ValidationIssue {
  severity: ValidationSeverity
  code: string
  path: string
  message: string
}

export interface ValidationResult {
  contractVersion: '1.0'
  valid: boolean
  issues: ValidationIssue[]
  manifest?: { files: Array<{ path: string; bytes: number; sha256: string }>; sha256: string }
}

/** API-owned immutable package metadata, keyed by the canonical SkillRevision ID. */
export interface CanonicalSkillArtifactView {
  revisionId: string
  packageDigest: string
  validation: ValidationResult
  license?: string
  compatibility?: Record<string, unknown>
}

export interface CanonicalSkillPackageInput {
  contractVersion: '1.0'
  files: Array<{ path: string; bytes: string; kind?: 'file' | 'symlink' | 'binary' }>
  license?: string
  origin?: Record<string, unknown>
  compatibility?: Record<string, unknown>
}

export function toCanonicalImportPackage(name: string, description: string, content: string): CanonicalSkillPackageInput {
  const slug = (name || 'legacy-skill').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'legacy-skill'
  const safeDescription = (description || 'Legacy Markdown skill').replace(/[\r\n]+/g, ' ').trim() || 'Legacy Markdown skill'
  return {
    contractVersion: '1.0',
    // The API remains authoritative for policy; this only transports legacy
    // Markdown as its deterministic minimum SKILL.md package.
    files: [{ path: 'SKILL.md', bytes: `---\nname: ${slug}\ndescription: ${JSON.stringify(safeDescription)}\n---\n\n${content.replace(/\r\n?/g, '\n')}` }],
  }
}

export function canConfirmSkillImport(result: ValidationResult | undefined): boolean {
  return result?.valid === true
}

export function validationIssueLabel(issue: ValidationIssue): string {
  return `${issue.path}: ${issue.code} — ${issue.message}`
}
