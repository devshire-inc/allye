import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { ProjectsModule } from "../projects/projects.module.js";
import { EpicsController } from "./epics.controller.js";
import { EpicsService } from "./epics.service.js";
import { EpicsRepository } from "./infrastructure/epics.repository.js";
import { EpicStatusRecalculator } from "./epic-status.recalculator.js";

@Module({
  imports: [DatabaseModule, ProjectsModule],
  controllers: [EpicsController],
  providers: [EpicsService, EpicsRepository, EpicStatusRecalculator],
  exports: [EpicsService, EpicStatusRecalculator, EpicsRepository],
})
export class EpicsModule {}
