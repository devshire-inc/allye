import { ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { LoggerService } from "../../common/logging/logger.service.js";
import { HOOK_CLOCK, type HookClock } from "./hook-clock.js";
import { HookCredentialsRepository, type HookDevice } from "./infrastructure/hook-credentials.repository.js";

/** At most this many devices per organization in the list (D-06; the cap of BR-12 keeps it there anyway). */
export const HOOK_DEVICES_PER_TENANT = 10;

export interface HookDeviceCaller {
  userId?: unknown;
  principal?: unknown;
}

/**
 * Settings → Devices (ALY-193 BR-09, D-06, D-22): the caller's active hook credentials across every organization
 * where their membership is active, and revoke by id and owner only. Only an interactive web session is served,
 * checked positively (`principal === "jwt"`, set only by AuthGuard's API-access-token branch). No step-up (D-15).
 */
@Injectable()
export class HookCredentialsService {
  constructor(
    private readonly repository: HookCredentialsRepository,
    @Inject(HOOK_CLOCK) private readonly clock: HookClock,
  ) {}

  async list(caller: HookDeviceCaller): Promise<{ items: HookDevice[] }> {
    const userId = this.requireInteractiveSession(caller, "list", "GET /api/hook-credentials");
    const devices = await this.repository.listDevices(userId, this.clock.now());
    const perTenant = new Map<string, number>();
    const items = devices.filter((device) => {
      const seen = perTenant.get(device.tenantId) ?? 0;
      perTenant.set(device.tenantId, seen + 1);
      return seen < HOOK_DEVICES_PER_TENANT;
    });
    return { items };
  }

  async revoke(caller: HookDeviceCaller, credentialId: string): Promise<void> {
    const userId = this.requireInteractiveSession(caller, "revoke", "DELETE /api/hook-credentials/:id");
    const revoked = await this.repository.revokeOwnedDevice(userId, credentialId, this.clock.now());
    if (!revoked) throw new NotFoundException("common.not_found");
    LoggerService.logInfo("hook_credential.revoked", {
      service: "HookCredentialsService",
      method: "revoke",
      user: { id: userId },
      data: { event: "hook_credential.revoked", reason: "user" },
    });
  }

  private requireInteractiveSession(caller: HookDeviceCaller, method: string, route: string): string {
    if (caller?.principal === "jwt" && typeof caller.userId === "string") return caller.userId;
    LoggerService.logWarn("auth.rejected", {
      service: "HookCredentialsService",
      method,
      ...(typeof caller?.userId === "string" && { user: { id: caller.userId } }),
      data: {
        event: "auth.rejected",
        reason: "interactive_session_required",
        principal: typeof caller?.principal === "string" ? caller.principal : "unknown",
        route,
      },
    });
    throw new ForbiddenException({
      code: "INTERACTIVE_SESSION_REQUIRED",
      message: "Managing devices needs a signed-in web session.",
    });
  }
}
