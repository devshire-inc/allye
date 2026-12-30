import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { ProjectsModule } from "../projects/projects.module.js";
import { EpicsModule } from "../epics/epics.module.js";
import { SpecsController } from "./specs.controller.js";
import { SpecsService } from "./specs.service.js";
import { SpecTransitionsService } from "./spec-transitions.service.js";
import { SpecVersionsService } from "./spec-versions.service.js";
import { SpecRelationsService } from "./spec-relations.service.js";
import { SpecInsightsService } from "./spec-insights.service.js";
import { SpecProgressRecalculator } from "./spec-progress.recalculator.js";
import { SpecsRepository } from "./infrastructure/specs.repository.js";

@Module({
  imports: [DatabaseModule, ProjectsModule, EpicsModule],
  controllers: [SpecsController],
  providers: [
    SpecsService,
    SpecTransitionsService,
    SpecVersionsService,
    SpecRelationsService,
    SpecInsightsService,
    SpecProgressRecalculator,
    SpecsRepository,
  ],
  exports: [SpecsService, SpecTransitionsService, SpecInsightsService, SpecProgressRecalculator, SpecsRepository],
})
export class SpecsModule {}
