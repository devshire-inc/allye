import { Module, forwardRef } from "@nestjs/common";
import { SkillsController } from "./skills.controller.js";
import { DistributionExecutionController } from "./distribution-execution.controller.js";
import { SkillsService } from "./skills.service.js";
import { SkillsRepository } from "./infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "./infrastructure/skill-lifecycle.repository.js";
import { SkillCorrelationsRepository } from "./infrastructure/skill-correlations.repository.js";
import { SkillCorrelationService } from "./skill-correlation.service.js";
import { GovernanceAuthorizationService } from "./governance-authorization.service.js";
import { SkillDistributionRepository } from "./infrastructure/skill-distribution.repository.js";
import { SkillDistributionService } from "./skill-distribution.service.js";
import { SkillDistributionGateService } from "./skill-distribution-gate.service.js";
import { IntegrityService } from "./integrity.service.js";
import { COMPATIBILITY_MATRIX_V1_PROVIDER } from "./canonical-skill/compatibility-matrix.v1.js";
import { MemoriesModule } from "../memories/memories.module.js";
import { CanonicalSkillValidator } from "./canonical-skill/canonical-skill.validator.js";
import { JwtModule } from "../../access/jwt/jwt.module.js";
import { AuditModule } from "../audit/audit.module.js";

@Module({
  imports: [
    forwardRef(() => MemoriesModule),
    JwtModule,
    forwardRef(() => AuditModule),
  ],
  controllers: [SkillsController, DistributionExecutionController],
  providers: [
    SkillsService,
    SkillsRepository,
    SkillLifecycleRepository,
    SkillCorrelationsRepository,
    SkillCorrelationService,
    GovernanceAuthorizationService,
    SkillDistributionRepository,
    COMPATIBILITY_MATRIX_V1_PROVIDER,
    SkillDistributionGateService,
    IntegrityService,
    SkillDistributionService,
    CanonicalSkillValidator,
  ],
  exports: [SkillsService, SkillCorrelationService],
})
export class SkillsModule {}
