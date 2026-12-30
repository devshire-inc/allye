import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { LoggerModule } from "../../common/logging/logger.module.js";
import { AGENT_RUN_TEXTS } from "../agent-runs/agent-runs.service.js";
import { UserSettingsModule } from "../user-settings/user-settings.module.js";
import { UserSettingsService } from "../user-settings/user-settings.service.js";
import { EventsController } from "./events.controller.js";
import { EventsService } from "./events.service.js";
import { PresenceRegistry } from "../live/requests/presence.js";
import { EventsRepository } from "./infrastructure/events.repository.js";

@Module({
  imports: [DatabaseModule, LoggerModule, UserSettingsModule],
  controllers: [EventsController],
  providers: [EventsService, EventsRepository, PresenceRegistry, { provide: AGENT_RUN_TEXTS, useExisting: UserSettingsService }],
  exports: [EventsService, EventsRepository, PresenceRegistry],
})
export class EventsModule {}
