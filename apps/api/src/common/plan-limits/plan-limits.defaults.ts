import type { PlanFeatureName } from "./plan-limits.constants.js";

/** Built-in limits of the Free plan (ALY-342 BR-01), used when the plan has no row for a feature. */
export const PLAN_LIMIT_DEFAULTS: Readonly<Record<PlanFeatureName, number>> = {
  max_teams: 1,
  max_members: 1,
  max_projects: 3,
  max_pats: 5,
  storage_mb: 500,
  max_memories: 500,
  max_skills: 10,
  max_kb_pages: 50,
};
