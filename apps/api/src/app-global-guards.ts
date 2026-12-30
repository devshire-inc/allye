import type { Provider, Type } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { HookCredentialGuard } from "./access/permissions/guards/hook-credential.guard.js";
import { McpDelegationGuard } from "./access/permissions/guards/mcp-delegation.guard.js";
import { UserThrottlerGuard } from "./common/security/user-throttler.guard.js";

/**
 * The global guards, in execution order (ALY-192 D-01). Step-up is not a global guard: AuthGuard enforces it
 * after it resolves the principal. HookCredentialGuard owns `alyh_` bearers (ALY-193 D-10): after the delegation
 * guard, and before the throttler so a refused hook request is keyed by IP. AppModule and the tests register
 * exactly this list.
 */
export const APP_GLOBAL_GUARDS: readonly Type[] = [McpDelegationGuard, HookCredentialGuard, UserThrottlerGuard];

/** APP_GUARD providers for APP_GLOBAL_GUARDS; McpDelegationGuard is the AuthModule instance (useExisting). */
export function appGlobalGuardProviders(): Provider[] {
  return APP_GLOBAL_GUARDS.map((guard): Provider =>
    guard === McpDelegationGuard ? { provide: APP_GUARD, useExisting: guard } : { provide: APP_GUARD, useClass: guard },
  );
}
