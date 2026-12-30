import { Injectable } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import type { KbEmbeddingsSetting, KbEmbeddingsSettingRequest } from "../kb.contract.js";
import { kbForbidden } from "../kb.errors.js";
import { isTenantAdmin } from "../policy/kb-policy.js";
import { KbPrincipal } from "../policy/kb-policy.types.js";
import { EmbedStep } from "./embed.step.js";
import { KbTenantSettingsRepository } from "./infrastructure/kb-tenant-settings.repository.js";

/**
 * Budget of the setting transaction. A disable nulls every vector of the tenant in one
 * statement, which can take long on a large tenant: the transaction gets 120 s, the statement timeout
 * stays below it so Postgres cancels cleanly before Prisma aborts, and maxWait bounds the wait for a
 * pooled connection (short on purpose: an exhausted pool should fail fast, not hold the request).
 */
export const KB_EMBEDDINGS_SETTING_TX = { timeoutMs: 120_000, maxWaitMs: 10_000, statementTimeoutMs: 115_000 } as const;

/**
 * Tenant embeddings setting (ALY-48 AC-05, D-115): tenant administrators only (inactive principals
 * included in the refusal), KB_FORBIDDEN for everyone else. The tenant is the principal's, never the
 * input's. A disable stores the flag and nulls the tenant's stored vectors in the same transaction
 * (AC-04, D-114); an enable stores the flag and, on a false -> true transition, marks after the commit
 * the tenant's pages whose chunks need embedding so the sweeper re-embeds them (C6).
 */
@Injectable()
export class KbTenantSettingsService {
  constructor(
    private readonly repository: KbTenantSettingsRepository,
    private readonly embed?: EmbedStep,
  ) {}

  async embeddings(principal: KbPrincipal): Promise<KbEmbeddingsSetting> {
    this.assertAdmin(principal);
    const stored = await this.repository.findEmbeddingsEnabled(principal.tenantId);
    return { embeddings_enabled: stored ?? true };
  }

  async updateEmbeddings(principal: KbPrincipal, input: KbEmbeddingsSettingRequest): Promise<KbEmbeddingsSetting> {
    this.assertAdmin(principal);
    const tenantId = principal.tenantId;
    const enabled = input.enabled;
    const { timeoutMs, maxWaitMs, statementTimeoutMs } = KB_EMBEDDINGS_SETTING_TX;
    const reenabled = await this.repository.transaction(
      async (tx) => {
        await this.repository.setStatementTimeout(tx, statementTimeoutMs);
        const previous = enabled ? await this.repository.lockEmbeddingsEnabled(tx, tenantId) : null;
        await this.repository.upsertEmbeddingsEnabled(tx, tenantId, enabled);
        if (!enabled) await this.repository.nullTenantVectors(tx, tenantId);
        return enabled && previous === false;
      },
      { timeoutMs, maxWaitMs },
    );
    if (reenabled) await this.markAfterReenable(tenantId);
    return { embeddings_enabled: enabled };
  }

  /** After the flag committed; a failure is logged only (the flag stands, the next startup sweep catches up). */
  private async markAfterReenable(tenantId: string): Promise<void> {
    if (!this.embed) return;
    try {
      await this.embed.markPagesNeedingEmbedding(undefined, tenantId);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      try {
        LoggerService.logWarn("kb embeddings re-enable marking failed", {
          service: "KbTenantSettingsService",
          method: "updateEmbeddings",
          data: { code: typeof code === "string" ? code : "KB_EMBED_MARK_FAILED", tenant_id: tenantId },
        });
      } catch {
        /* logging never fails the request */
      }
    }
  }

  private assertAdmin(principal: KbPrincipal): void {
    if (!principal.active || !isTenantAdmin(principal)) {
      throw kbForbidden("Only a tenant administrator can read or change the knowledge base embeddings setting.");
    }
  }
}
