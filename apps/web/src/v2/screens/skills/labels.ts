import { SKILL_CATEGORY_DEFS } from "@/types/skill";
import type { SkillCategory, SkillScope, TSkill } from "@/types/skills.types";

// Display labels shared by the Skills library and detail (ALY-75). Scope labels as in v1 (organization = Company).
export const SCOPE_LABELS: Record<SkillScope, string> = {
  personal: "Personal",
  team: "Team",
  organization: "Company",
};

/** Name of a category id (the id itself when unknown). */
export function categoryName(category: SkillCategory): string {
  return SKILL_CATEGORY_DEFS.find((item) => item.id === category)?.name ?? category;
}

/** Owner shown on cards and in the detail (v1 SkillEditor / SkillsLibrary chain). */
export function ownerLabel(skill: TSkill): string {
  return skill.owner?.name ?? skill.team?.name ?? skill.tenant?.name ?? skill.author?.name ?? "Unknown owner";
}
