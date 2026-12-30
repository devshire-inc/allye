import { Module } from "@nestjs/common";
import { UserSettingsModule } from "../user-settings/user-settings.module.js";
import { UserSettingsService } from "../user-settings/user-settings.service.js";
import { DatabaseModule } from "../../database/database.module.js";
import { AGENT_RUN_BINDING } from "./agent-run-binding.port.js";
import { AgentRunBindingService } from "./agent-run-binding.service.js";
import { AGENT_RUN_REQUEST_TERMINATOR } from "./agent-run-request-terminator.port.js";
import { AGENT_RUNS_CLOCK, SystemAgentRunsClock } from "./agent-runs-clock.js";
import { LIVE_CHANGE_SINK } from "./live-change-sink.js";
import { LiveModule } from "../live/live.module.js";
import { LiveSink } from "../live/live-sink.js";
import { LiveRequestsService } from "../live/requests/requests.service.js";
import { KbSweeperLock } from "../kb/sweepers/sweeper-lock.js";
import { AgentRunsSweeper } from "./agent-runs.sweeper.js";
import { AgentRunsSweeperRepository } from "./infrastructure/agent-runs-sweeper.repository.js";
import { AgentRunsController } from "./agent-runs.controller.js";
import { HookOnlyGuard } from "./hook-only.guard.js";
import { AGENT_RUN_TEXTS, AgentRunsService } from "./agent-runs.service.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import { AgentRunBindingRepository } from "./infrastructure/agent-run-binding.repository.js";
import { AgentRunsRepository } from "./infrastructure/agent-runs.repository.js";

/** Ingest controller (ALY-201.8); registered in AppModule. */
@Module({
  imports: [DatabaseModule, LiveModule, UserSettingsModule],
  controllers: [AgentRunsController],
  providers: [
    AgentRunsService,
    HookOnlyGuard,
    AgentRunsRepository,
    { provide: AGENT_RUNS_CLOCK, useClass: SystemAgentRunsClock },
    AgentRunBindingRepository,
    // Narrow provider instead of importing the whole ProjectsModule; PermissionsService comes from the global module.
    ProjectAccessService,
    { provide: AGENT_RUN_BINDING, useClass: AgentRunBindingService },
    // ALY-268 D-01 / ALY-268.5: the request layer ends the run's pending requests when the ingest reports a command or run end.
    { provide: AGENT_RUN_REQUEST_TERMINATOR, useExisting: LiveRequestsService },
    // ALY-257 D-23: the Detailed Live lookup (fails closed), the single source for every text path.
    { provide: AGENT_RUN_TEXTS, useExisting: UserSettingsService },
    // D-05 / ALY-202.6: the change port is served by the live layer (LiveModule never imports this module).
    { provide: LIVE_CHANGE_SINK, useExisting: LiveSink },
    // ALY-201.7: KbSweeperLock needs only PrismaService (DatabaseModule); KbModule is not imported.
    KbSweeperLock,
    AgentRunsSweeperRepository,
    AgentRunsSweeper,
  ],
  exports: [AgentRunsService, LIVE_CHANGE_SINK, AGENT_RUN_TEXTS, AGENT_RUN_REQUEST_TERMINATOR],
})
export class AgentRunsModule {}
