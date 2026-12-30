import type {
  ExportFormat,
  SkillCategory,
  SkillLifecycleStatus,
  SkillListLifecycleStatus,
  SkillOriginKind,
  SkillOwner,
  SkillReleaseView,
  SkillScope,
  SourceRelease,
  TSkill,
} from './skills.types'

/** UI-only mappings over the canonical Skills v2 contract. */
export type {
  ExportFormat,
  ForkPersonalInput,
  InternalSkillScope,
  SkillAuthor,
  SkillCapability,
  SkillCategory,
  SkillLifecycleState,
  SkillLifecycleStatus,
  SkillListLifecycleStatus,
  SkillOriginKind,
  SkillOwner,
  SkillReleaseView,
  SkillResource,
  SkillScope,
  SourceRelease,
  TSkill,
  TSkillRevision,
  SkillSubmissionStatus,
  SkillSubmissionView,
  SubmitSkillInput,
  SkillDecisionValue,
  DecideSkillSubmissionInput,
  ReviewDecisionView,
  SkillGrant,
  SkillGrantRole,
  SkillGovernanceAction,
  SkillGovernanceCode,
} from './skills.types'

export type SortOption = 'recent' | 'name'
export type ViewMode = 'table' | 'grid' | 'grouped' | 'ecosystem'

export interface SkillReleaseMetadata {
  id: string;
  version?: string;
  contentDigest?: string | null;
}

/** Returns only the immutable API release identity; never the mutable skill id. */
export function getSkillSourceRelease(skill: TSkill): SkillReleaseMetadata | null {
  if (skill.sourceRelease?.id) return skill.sourceRelease
  if (skill.release?.release_id && (skill.release.status === 'approved' || skill.release.status === 'published' || skill.isCurrent === true)) {
    return {
      id: skill.release.release_id,
      version: skill.release.version ?? skill.version,
      contentDigest: skill.release.content_hash ?? skill.canonicalHash ?? skill.contentDigest ?? '',
    }
  }
  if (skill.isCurrent === true && skill.approvedRevisionId) {
    return { id: skill.approvedRevisionId, version: skill.version, contentDigest: skill.canonicalHash ?? skill.contentDigest }
  }
  return null
}

export interface SkillCategoryItem {
  id: SkillCategory;
  name: string;
  slug: string;
  icon?: string;
  count: number;
}

export interface SkillResolution {
  selected: TSkill | null;
  candidates: TSkill[];
  scope: SkillScope | null;
  owner: { type: SkillScope; id: string | null } | null;
  rule: string;
  reason: string;
  conflict: boolean;
}

export interface SkillFilters {
  scope: SkillScope | 'all';
  sort: SortOption;
  sortDirection?: 'asc' | 'desc';
  search: string;
  category?: string;
  ownerId?: string;
  lifecycle?: SkillListLifecycleStatus;
  runtime?: string;
}

export const SCOPE_CONFIG: Record<SkillScope, { label: string; color: string; icon: string }> = {
  personal: { label: 'Personal', color: 'text-blue-600 bg-blue-500/10', icon: 'User' },
  team: { label: 'Team', color: 'text-purple-600 bg-purple-500/10', icon: 'Users' },
  organization: { label: 'Organization', color: 'text-amber-600 bg-amber-500/10', icon: 'Building2' },
}

export { SKILL_EXPORT_FORMAT_OPTIONS } from './skills.types'

export const SKILL_CATEGORY_DEFS: ReadonlyArray<{ id: SkillCategory; name: string; slug: string }> = [
  { id: 'frontend', name: 'Frontend', slug: 'frontend' },
  { id: 'backend', name: 'Backend', slug: 'backend' },
  { id: 'mobile', name: 'Mobile', slug: 'mobile' },
  { id: 'fullstack', name: 'Fullstack', slug: 'fullstack' },
  { id: 'devops', name: 'DevOps', slug: 'devops' },
  { id: 'infrastructure', name: 'Infrastructure', slug: 'infrastructure' },
  { id: 'architecture', name: 'Architecture', slug: 'architecture' },
  { id: 'code_review', name: 'Code Review', slug: 'code_review' },
  { id: 'testing', name: 'Testing', slug: 'testing' },
  { id: 'security', name: 'Security', slug: 'security' },
  { id: 'documentation', name: 'Documentation', slug: 'documentation' },
  { id: 'performance', name: 'Performance', slug: 'performance' },
  { id: 'other', name: 'Other', slug: 'other' },
]

export function buildCategoriesFromSkills(skills: TSkill[]): SkillCategoryItem[] {
  const categoryCounts: Partial<Record<SkillCategory, number>> = {}
  for (const skill of skills) categoryCounts[skill.category] = (categoryCounts[skill.category] ?? 0) + 1
  return SKILL_CATEGORY_DEFS.map((category) => ({ ...category, count: categoryCounts[category.id] ?? 0 }))
}

export const SKILL_CATEGORIES: SkillCategoryItem[] = SKILL_CATEGORY_DEFS.map((category) => ({ ...category, count: 0 }))
