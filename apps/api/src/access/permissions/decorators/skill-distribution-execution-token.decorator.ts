import { SetMetadata } from "@nestjs/common";

export const ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN = "allowSkillDistributionExecutionToken";

/** Restricts bearer execution JWTs to the two distribution result endpoints. */
export const AllowSkillDistributionExecutionToken = () =>
  SetMetadata(ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN, true);
