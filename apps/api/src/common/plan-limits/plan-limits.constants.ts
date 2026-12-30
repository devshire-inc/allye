/** The eight limits of a plan, in the order of the usage answer (ALY-342 D-01, D-02). */
export const PLAN_FEATURES = {
  MAX_TEAMS: "max_teams",
  MAX_MEMBERS: "max_members",
  MAX_PROJECTS: "max_projects",
  MAX_PATS: "max_pats",
  STORAGE_MB: "storage_mb",
  MAX_MEMORIES: "max_memories",
  MAX_SKILLS: "max_skills",
  MAX_KB_PAGES: "max_kb_pages",
} as const;

export type PlanFeatureName = (typeof PLAN_FEATURES)[keyof typeof PLAN_FEATURES];

export const BYTES_PER_MB = 1048576;

/** The only limits that apply on an own server, whatever the plan (ALY-342 BR-11, D-14). */
export const OWN_SERVER_FEATURES: ReadonlySet<PlanFeatureName> = new Set([PLAN_FEATURES.MAX_TEAMS, PLAN_FEATURES.MAX_MEMBERS]);

/** Code of the 503 when too many creations wait for the same limit; nothing was created. */
export const PLAN_LIMIT_BUSY = "PLAN_LIMIT_BUSY";
