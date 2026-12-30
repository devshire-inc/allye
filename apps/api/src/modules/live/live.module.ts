import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { PrismaService } from "../../database/prisma.service.js";
import { EventsModule } from "../events/events.module.js";
import { EventsService } from "../events/events.service.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import { AGENT_RUN_TEXTS } from "../agent-runs/agent-runs.service.js";
import { UserSettingsModule } from "../user-settings/user-settings.module.js";
import { UserSettingsService } from "../user-settings/user-settings.service.js";
import { LiveRepository } from "./infrastructure/live.repository.js";
import { LivePushStoreModule } from "./push/push-store.module.js";
import { LiveRequestsRepository } from "./infrastructure/live-requests.repository.js";
import {
  createPgListenerClient,
  LIVE_BUS_CLIENT_FACTORY,
  LIVE_BUS_CONFIG,
  LIVE_BUS_EXECUTOR,
  LIVE_BUS_LOCAL_RECIPIENTS,
  LiveBus,
  resolveLiveBusConfig,
  type LiveBusExecutor,
  type LiveLocalRecipients,
} from "./live-bus.js";
import { LiveInteractiveGuard, LiveReadGuard, LiveController } from "./live.controller.js";
import { LiveReadService } from "./live-read.service.js";
import { LiveSink } from "./live-sink.js";
import { LiveSpecProgressService } from "./live-spec-progress.service.js";
import { LiveRequestDecisionController, LiveRequestsController, LiveRunRequestsController } from "./requests/requests.controller.js";
import { LivePushController } from "./push/push.controller.js";
import { LivePushService } from "./push/push.service.js";
import { LiveRequestNonce } from "./requests/nonce.js";
import { LiveInteractiveSessionGuard } from "./requests/session-class.guard.js";
import { LIVE_PRESENCE, PresenceRegistry } from "./requests/presence.js";
import { LIVE_REQUEST_EVENTS, LiveRequestsService } from "./requests/requests.service.js";
import { LiveRequestEventsPublisher } from "./requests/requests.events.js";
import { LiveRequestsReadService } from "./requests/requests.read.js";
import { LiveRequestsSweeper } from "./requests/requests.sweeper.js";
import { KbSweeperLock } from "../kb/sweepers/sweeper-lock.js";
import { TASK_PROGRESS_NOTIFIER } from "../projects/shared/project-events.publisher.js";

/**
 * GET /api/live (ALY-202.2), the cross-replica bus (.4) and the sink (.6); registered in AppModule.
 * PermissionsService comes from the global module. AgentRunsModule imports this module (never the reverse).
 */
@Module({
  imports: [DatabaseModule, EventsModule, UserSettingsModule, LivePushStoreModule],
  controllers: [LiveController, LiveRequestsController, LiveRequestDecisionController, LiveRunRequestsController, LivePushController],
  providers: [
    LiveReadService,
    LiveRepository,
    LiveRequestsRepository,
    // ALY-268.9: web push (subscriptions, SSRF checks, content-free throttled sending); VAPID keys from ConfigService.
    // ALY-274.4: LivePushRepository comes from LivePushStoreModule (one instance, also used by the account-security paths).
    LivePushService,
    LiveRequestsService,
    // ALY-268.8: the owner read of a run's requests.
    LiveRequestsReadService,
    // ALY-268.7: the real `request` event publisher (owner stream through the bus).
    LiveRequestEventsPublisher,
    { provide: LIVE_REQUEST_EVENTS, useExisting: LiveRequestEventsPublisher },
    // ALY-268.6: the stateless decision nonce (key LIVE_REQUEST_NONCE_KEY from ConfigService) and the interactive-session guard.
    LiveRequestNonce,
    LiveInteractiveSessionGuard,
    // ALY-268.5: KbSweeperLock needs only PrismaService (DatabaseModule); KbModule is not imported.
    KbSweeperLock,
    LiveRequestsSweeper,
    // ALY-268 D-11: the in-process registry of connected owner streams (provided by EventsModule).
    { provide: LIVE_PRESENCE, useExisting: PresenceRegistry },
    LiveReadGuard,
    LiveInteractiveGuard,
    ProjectAccessService,
    LiveBus,
    LiveSink,
    // ALY-257 D-23: the Detailed Live lookup for pushes and reads (fails closed); same source as ingest.
    { provide: AGENT_RUN_TEXTS, useExisting: UserSettingsService },
    LiveSpecProgressService,
    // Optional notifier of ProjectEventsPublisher (D-06); the token lives next to the publisher so Projects never imports Live.
    { provide: TASK_PROGRESS_NOTIFIER, useExisting: LiveSpecProgressService },
    // Plain pg_notify statement on the pooled client (valid under transaction pooling). executeRaw, not queryRaw:
    // pg_notify returns void, which Prisma cannot deserialize.
    {
      provide: LIVE_BUS_EXECUTOR,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService): LiveBusExecutor => ({
        // The bus only ever sends `SELECT pg_notify($1, $2)`: both values stay bound parameters in a tagged template (no *RawUnsafe, ALY-202).
        query: (_text, values) => prisma.$executeRaw`SELECT pg_notify(${String(values[0])}, ${String(values[1])})`,
      }),
    },
    { provide: LIVE_BUS_CLIENT_FACTORY, useValue: createPgListenerClient },
    { provide: LIVE_BUS_CONFIG, useFactory: () => resolveLiveBusConfig(process.env) },
    {
      provide: LIVE_BUS_LOCAL_RECIPIENTS,
      inject: [EventsService],
      useFactory: (events: EventsService): LiveLocalRecipients => ({ list: () => events.listUserRecipients() }),
    },
  ],
  exports: [LiveReadService, LiveSink, LiveBus, TASK_PROGRESS_NOTIFIER, LiveRequestsRepository, LiveRequestsService, LiveRequestNonce, LivePushService],
})
export class LiveModule {}
