import { LiveModule } from "../live/live.module.js";
import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { PlanLimitsModule } from "../../common/plan-limits/plan-limits.module.js";
import { EventsModule } from "../events/events.module.js";
import { ProjectsController } from "./projects.controller.js";
import { ProjectAppsController } from "./project-apps.controller.js";
import { ProjectAppsResolveController } from "./project-apps-resolve.controller.js";
import { ProjectsService } from "./projects.service.js";
import { ProjectAppsService } from "./project-apps.service.js";
import { ProjectAppsResolveService } from "./project-apps-resolve.service.js";
import { ProjectsRepository } from "./infrastructure/projects.repository.js";
import { ProjectAccessService } from "./shared/project-access.service.js";
import { ProjectActivityRecorder } from "./shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "./shared/project-events.publisher.js";

/** PermissionsService comes from the global PermissionsModule. */
@Module({
  imports: [DatabaseModule, EventsModule, LiveModule, PlanLimitsModule],
  controllers: [ProjectsController, ProjectAppsController, ProjectAppsResolveController],
  providers: [
    ProjectsService,
    ProjectAppsService,
    ProjectAppsResolveService,
    ProjectsRepository,
    ProjectAccessService,
    ProjectActivityRecorder,
    ProjectEventsPublisher,
  ],
  exports: [ProjectsService, ProjectsRepository, ProjectAccessService, ProjectActivityRecorder, ProjectEventsPublisher],
})
export class ProjectsModule {}
