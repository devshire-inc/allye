import { Global, Module } from "@nestjs/common";
import { DEPLOYMENT_MODE, readDeploymentMode } from "../../config/deployment.js";
import { PlanLimitsService } from "./plan-limits.service.js";
import { PlanUsageRepository } from "./plan-usage.repository.js";

@Global()
@Module({
  providers: [PlanLimitsService, PlanUsageRepository, { provide: DEPLOYMENT_MODE, useFactory: readDeploymentMode }],
  exports: [PlanLimitsService, PlanUsageRepository, DEPLOYMENT_MODE],
})
export class PlanLimitsModule {}
