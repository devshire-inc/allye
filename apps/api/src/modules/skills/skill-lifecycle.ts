import { BadRequestException } from "@nestjs/common";
import { SkillLifecycleStatus } from "./dto/lifecycle.dto.js";

export const VALID_LIFECYCLE_TRANSITIONS: Record<string, readonly string[]> = {
  [SkillLifecycleStatus.DRAFT]: [SkillLifecycleStatus.IN_REVIEW],
  [SkillLifecycleStatus.IN_REVIEW]: [
    SkillLifecycleStatus.REJECTED,
    SkillLifecycleStatus.APPROVED,
  ],
  [SkillLifecycleStatus.REJECTED]: [SkillLifecycleStatus.DRAFT],
  [SkillLifecycleStatus.APPROVED]: [],
};

export function assertTransition(
  from: SkillLifecycleStatus | string,
  to: SkillLifecycleStatus | string,
): void {
  if (!VALID_LIFECYCLE_TRANSITIONS[from]?.includes(to)) {
    throw new BadRequestException(`Invalid skill lifecycle transition: ${from} -> ${to}`);
  }
}

export function isApproved(status: string): boolean {
  return status === SkillLifecycleStatus.APPROVED;
}
