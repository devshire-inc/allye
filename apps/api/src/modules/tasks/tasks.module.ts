import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { ProjectsModule } from "../projects/projects.module.js";
import { EpicsModule } from "../epics/epics.module.js";
import { SpecsModule } from "../specs/specs.module.js";
import { SpecTasksController, TasksController } from "./tasks.controller.js";
import { ProjectInsightsController } from "./project-insights.controller.js";
import { TasksService } from "./tasks.service.js";
import { TaskBulkService } from "./task-bulk.service.js";
import { TaskBulkUpdateService } from "./task-bulk-update.service.js";
import { TaskTransitionsService } from "./task-transitions.service.js";
import { TaskDependenciesService } from "./task-dependencies.service.js";
import { ProjectInsightsService } from "./project-insights.service.js";
import { TasksRepository } from "./infrastructure/tasks.repository.js";
import { ProjectInsightsRepository } from "./infrastructure/project-insights.repository.js";

@Module({
  imports: [DatabaseModule, ProjectsModule, EpicsModule, SpecsModule],
  controllers: [TasksController, SpecTasksController, ProjectInsightsController],
  providers: [
    TasksService,
    TaskBulkService,
    TaskBulkUpdateService,
    TaskTransitionsService,
    TaskDependenciesService,
    ProjectInsightsService,
    TasksRepository,
    ProjectInsightsRepository,
  ],
  exports: [TasksService, TaskTransitionsService, TasksRepository],
})
export class TasksModule {}
