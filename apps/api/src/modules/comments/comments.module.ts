import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { ActivityEventsModule } from "../activity-events/activity-events.module.js";
import { EventsModule } from "../events/events.module.js";
import { ProjectsModule } from "../projects/projects.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { CommentsController } from "./comments.controller.js";
import { CommentsService } from "./comments.service.js";
import { CommentsRepository } from "./infrastructure/comments.repository.js";

@Module({
  imports: [DatabaseModule, ActivityEventsModule, EventsModule, ProjectsModule, StorageModule],
  controllers: [CommentsController],
  providers: [CommentsService, CommentsRepository],
  exports: [CommentsService],
})
export class CommentsModule {}
