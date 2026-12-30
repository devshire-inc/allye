import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { OAuthModule } from "../../modules/oauth/oauth.module.js";
import { HOOK_CLOCK, SystemHookClock } from "./hook-clock.js";
import { HookCredentialsController } from "./hook-credentials.controller.js";
import { HookCredentialsService } from "./hook-credentials.service.js";
import { HookPairingsController } from "./hook-pairings.controller.js";
import { HookPairingsService } from "./hook-pairings.service.js";
import { HookCredentialAuthService } from "./hook-credential-auth.service.js";
import { HookCredentialAuthRepository } from "./infrastructure/hook-credential-auth.repository.js";
import { HookCredentialsRepository } from "./infrastructure/hook-credentials.repository.js";

/**
 * Hook credentials (ALY-193): MCP-started pairing, its unauthenticated exchange, Settings → Devices (list and
 * revoke, ALY-193.6), and the authentication behind
 * the global HookCredentialGuard (exported so AppModule's APP_GUARD can resolve it).
 */
@Module({
  imports: [DatabaseModule, OAuthModule],
  controllers: [HookPairingsController, HookCredentialsController],
  providers: [
    HookPairingsService,
    HookCredentialsService,
    HookCredentialsRepository,
    HookCredentialAuthService,
    HookCredentialAuthRepository,
    { provide: HOOK_CLOCK, useClass: SystemHookClock },
  ],
  exports: [HOOK_CLOCK, HookCredentialsRepository, HookCredentialAuthService],
})
export class HookCredentialsModule {}
