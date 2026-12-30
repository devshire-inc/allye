/**
 * Shared domain types used across modules (projects, docs, skills, todos, memories).
 */

/** Priority scale shared by projects, specs, tasks and other entities. */
export type PriorityKey = "critical" | "high" | "medium" | "low";

/** Minimal team member shape used by assignee pickers and badges. */
export interface TeamMember {
  id: string;
  name: string;
  email: string;
  avatar_url?: string;
  avatarUrl?: string;
  initials?: string;
}
