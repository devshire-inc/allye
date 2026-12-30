import type {
  SkillCategory,
  SkillRevisionStatus,
  SkillScope,
} from "@prisma/client";

export type SkillOrderBy =
  | "updated_at"
  | "install_count"
  | "fork_count"
  | "rating";

/** Canonical page envelope shared by the internal API consumers, including MCP. */
export interface SkillPage<T = unknown> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

/** Canonical filters shared by the internal API consumers, including MCP. */
export interface InternalSkillFilters {
  scope?: SkillScope;
  category?: SkillCategory;
  ownerId?: string;
  /** Compatibility alias for clients using snake_case query names. */
  owner_id?: string;
  /**
   * Narrows team-scope skills to this team (lowercased UUID from `team_id`),
   * ANDed with ownerId. Absent means every authorized team, as before.
   */
  teamId?: string;
  lifecycle?: SkillRevisionStatus;
  /** Compatibility alias for lifecycle. */
  status?: SkillRevisionStatus;
  runtime?: string;
  limit: number;
  offset: number;
  includeContent?: boolean;
  query?: string;
  orderBy?: SkillOrderBy;
  officialOnly?: boolean;
}
