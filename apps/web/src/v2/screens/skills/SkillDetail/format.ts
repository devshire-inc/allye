import { format, parseISO } from "date-fns";

import type { TSkill, TSkillRevision } from "@/types/skills.types";

// Date and revision display helpers of the skill detail (ALY-75.8).
/** "Jan 2, 2026", or the unknown-date text (v1 "Unknown date"). */
export function day(value: string | undefined): string {
  if (!value) return "Unknown date";
  try {
    return format(parseISO(value), "MMM d, yyyy");
  } catch {
    return "Unknown date";
  }
}

export function dayTime(value: string | undefined): string {
  if (!value) return "Unknown date";
  try {
    return format(parseISO(value), "MMM d, yyyy HH:mm");
  } catch {
    return "Unknown date";
  }
}

export function revisionLabel(revision: TSkillRevision): string {
  return String(revision.version ?? revision.revisionNumber ?? revision.id.slice(0, 8));
}

export function revisionAuthor(revision: TSkillRevision, skill: TSkill): string {
  return revision.author?.name ?? revision.authorId ?? skill.author?.name ?? "Unknown author";
}
