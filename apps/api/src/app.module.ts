import { Module, MiddlewareConsumer } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_INTERCEPTOR, APP_FILTER } from "@nestjs/core";
import { ScheduleModule } from "@nestjs/schedule";
import { ThrottlerModule } from "@nestjs/throttler";
import { RollingWindowThrottlerStorage } from "./common/security/rolling-window-throttler.storage.js";
import { env } from "./config/environments.js";
import { GeminiRateLimiterModule } from "./modules/gemini-rate-limiter/gemini-rate-limiter.module.js";
import {
  LoggerModule,
  LoggingInterceptor,
  ErrorLoggingFilter,
  CorrelationMiddleware,
} from "./common/logging/index.js";
import { AuditInterceptor } from "./modules/audit/interceptors/audit.interceptor.js";
import { appGlobalGuardProviders } from "./app-global-guards.js";
import { DatabaseModule } from "./database/database.module.js";
import { I18nModule } from "nestjs-i18n";
import { i18nOptions } from "./i18n/i18n.options.js";
import { SignInCodeModule } from "./access/sign-in-code/sign-in-code.module.js";
import { PasskeysModule } from "./access/passkeys/passkeys.module.js";
import { AuthModule } from "./access/auth/auth.module.js";
import { HealthController } from "./health.controller.js";

import { MemoriesModule } from "./modules/memories/memories.module.js";

import { UsersModule } from "./modules/users/users.module.js";
import { TenantsModule } from "./modules/tenants/tenants.module.js";
import { TeamsModule } from "./modules/teams/teams.module.js";
import { AccessGroupsModule } from "./access/permissions/access-groups/access-groups.module.js";
import { PermissionsModule } from "./access/permissions/permissions.module.js";
import { AuditModule } from "./modules/audit/audit.module.js";
import { TodoItemsModule } from "./modules/todo-items/todo-items.module.js";
import { EmbeddingsModule } from "./modules/embeddings/embeddings.module.js";
import { UserLlmProvidersModule } from "./modules/user-llm-providers/user-llm-providers.module.js";
import { SecurityModule } from "./common/security/index.js";
import { SkillsModule } from "./modules/skills/skills.module.js";
import { ApiCatalogModule } from "./modules/api-catalog/api-catalog.module.js";
import { EventsModule } from "./modules/events/events.module.js";
import { MembersModule } from "./modules/members/members.module.js";
import { UserSettingsModule } from "./modules/user-settings/user-settings.module.js";
import { StorageModule } from "./modules/storage/storage.module.js";
import { OrganizationModule } from "./modules/organization/organization.module.js";
import { TeamMembersModule } from "./modules/team-members/team-members.module.js";
import { TeamRequiredInterceptor } from "./access/permissions/interceptors/team-required.interceptor.js";
import { ActivityEventsModule } from "./modules/activity-events/activity-events.module.js";
import { CommentsModule } from "./modules/comments/comments.module.js";
import { OAuthModule } from "./modules/oauth/oauth.module.js";
import { KbModule } from "./modules/kb/kb.module.js";
import { KbEmbeddingBridgeModule } from "./modules/kb-embedding-bridge/kb-embedding-bridge.module.js";
import { ProjectsModule } from "./modules/projects/projects.module.js";
import { EpicsModule } from "./modules/epics/epics.module.js";
import { SpecsModule } from "./modules/specs/specs.module.js";
import { TasksModule } from "./modules/tasks/tasks.module.js";
import { AgentRunsModule } from "./modules/agent-runs/agent-runs.module.js";
import { LiveModule } from "./modules/live/live.module.js";
import { GateModule } from "./access/gate/gate.module.js";
import { TermsModule } from "./modules/terms/terms.module.js";
import { HookCredentialsModule } from "./access/hook-credentials/hook-credentials.module.js";
import { PlanLimitsModule } from "./common/plan-limits/plan-limits.module.js";
import { AuthBridgeModule } from "./access/auth-bridge/auth-bridge.module.js";
import { WaitlistModule } from "./access/waitlist/waitlist.module.js";
import { BillingModule } from "./modules/billing/billing.module.js";
import { AccountModule } from "./modules/account/account.module.js";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    GeminiRateLimiterModule,
    ScheduleModule.forRoot(),
    SecurityModule,
    ThrottlerModule.forRoot({
      throttlers: [
        {
          name: "default",
          ttl: env.RATE_LIMIT_WINDOW,
          limit: env.RATE_LIMIT_MAX,
        },
      ],
      storage: new RollingWindowThrottlerStorage(),
    }),
    LoggerModule,
    PlanLimitsModule,
    DatabaseModule,
    I18nModule.forRoot(i18nOptions),
    AuthModule,
    SignInCodeModule,
    PasskeysModule,
    MemoriesModule,
    UsersModule,
    TenantsModule,
    TeamsModule,
    AccessGroupsModule,
    PermissionsModule,
    AuditModule,
    TodoItemsModule,
    EmbeddingsModule,
    UserLlmProvidersModule,
    SkillsModule,
    ApiCatalogModule,
    EventsModule,
    MembersModule,
    UserSettingsModule,
    StorageModule,
    OrganizationModule,
    TeamMembersModule,
    ActivityEventsModule,
    CommentsModule,
    ProjectsModule,
    EpicsModule,
    SpecsModule,
    TasksModule,
    OAuthModule,
    HookCredentialsModule,
    AuthBridgeModule,
    WaitlistModule,
    AccountModule,
    BillingModule,
    AgentRunsModule,
    LiveModule,
    TermsModule,
    GateModule,
    KbModule,
    KbEmbeddingBridgeModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: ErrorLoggingFilter,
    },
    // Global guards in order (ALY-192 D-01); step-up runs inside AuthGuard, never as a global guard.
    ...appGlobalGuardProviders(),
    {
      provide: APP_INTERCEPTOR,
      useClass: TeamRequiredInterceptor,
    },
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(CorrelationMiddleware).forRoutes("{*splat}");
  }
}
