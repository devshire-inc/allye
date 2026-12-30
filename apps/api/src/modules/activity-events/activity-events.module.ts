import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { LoggerModule } from "../../common/logging/logger.module.js";
import { EventsModule } from "../events/events.module.js";
import { ProjectsModule } from "../projects/projects.module.js";
import { ActivityEventsController } from "./activity-events.controller.js";
import { ActivityEventsService } from "./activity-events.service.js";
import { ActivityEventsRepository } from "./infrastructure/activity-events.repository.js";

@Module({
  imports: [DatabaseModule, LoggerModule, EventsModule, ProjectsModule],
  controllers: [ActivityEventsController],
  providers: [ActivityEventsService, ActivityEventsRepository],
  exports: [ActivityEventsService],
})
export class ActivityEventsModule {}
