import { Logger, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { GeminiRateLimiterModule } from "../gemini-rate-limiter/gemini-rate-limiter.module.js";
import { GeminiRateLimiterService } from "../gemini-rate-limiter/gemini-rate-limiter.service.js";
import { GeminiLlmAdapter } from "./infrastructure/gemini-llm.adapter.js";
import { GeminiEmbeddingAdapter } from "./infrastructure/gemini-embedding.adapter.js";
import {
  LLM_GATEWAY_ALERTS,
  LoggingLlmGatewayAlerts,
  OpenRouterLlmAdapter,
  type LlmGatewayAlerts,
} from "./infrastructure/openrouter-llm.adapter.js";
import {
  OpenRouterEmbeddingAdapter,
  type EmbeddingGatewayAlerts,
} from "./infrastructure/openrouter-embedding.adapter.js";
import { LLM_CONFIG, loadLlmConfig, type LlmConfig } from "./llm.config.js";
import { LLM_PORT, type LlmPort } from "./ports/llm.port.js";
import { EMBEDDING_PORT, type EmbeddingPort } from "./ports/embedding.port.js";
import { RateLimiter } from "./infrastructure/rate-limiter.js";
import { DailySpendCap, TenantQuota } from "./infrastructure/tenant-quota.js";
import { LimitedLlmPort } from "./infrastructure/limited-llm.port.js";
import {
  LimitedEmbeddingPort,
  RetryingEmbeddingPort,
  type EmbeddingTenantCapDeps,
} from "./infrastructure/retrying-embedding.port.js";
import {
  VersionedEmbeddingPort,
  buildEmbeddingV2Port,
} from "./infrastructure/versioned-embedding.port.js";

/** Neutral limiter shared by both decorators (process-local, per-key state). */
export const LLM_RATE_LIMITER = Symbol("LLM_RATE_LIMITER");
export const LLM_TENANT_QUOTA = Symbol("LLM_TENANT_QUOTA");
/**
 * The OpenRouter embedding adapter as its own provider so Nest runs its
 * canary lifecycle (OnModuleInit/OnModuleDestroy). null on the direct path.
 */
export const OPENROUTER_EMBEDDING_ADAPTER = Symbol("OPENROUTER_EMBEDDING_ADAPTER");

/**
 * ALY-37 provider seam. Callers inject LLM_PORT / EMBEDDING_PORT and never an
 * adapter or an SDK. ConfigService comes from the global ConfigModule.
 *
 * LLM_CONFIG is read once at boot (AC-17): changing LLM_CHAT_PROVIDER needs a
 * restart, and an invalid combination fails the boot.
 */
@Module({
  imports: [GeminiRateLimiterModule],
  providers: [
    { provide: LLM_CONFIG, useFactory: (): LlmConfig => loadLlmConfig() },
    { provide: LLM_GATEWAY_ALERTS, useClass: LoggingLlmGatewayAlerts },
    {
      provide: LLM_RATE_LIMITER,
      useFactory: (llm: LlmConfig): RateLimiter =>
        new RateLimiter({
          maxConcurrent: llm.limits.maxConcurrent,
          maxQueue: llm.limits.maxQueue,
          retryAfterMs: llm.limits.retryAfterMs,
        }),
      inject: [LLM_CONFIG],
    },
    {
      provide: LLM_TENANT_QUOTA,
      useFactory: (llm: LlmConfig): TenantQuota =>
        new TenantQuota({
          maxPerTenant: TenantQuota.maxPerTenant(
            llm.limits.maxConcurrent + llm.limits.maxQueue,
            llm.limits.tenantMaxShare,
          ),
        }),
      inject: [LLM_CONFIG],
    },
    {
      // The chosen adapter is wrapped by LimitedLlmPort (cap, quota, limiter,
      // one retry). The direct Gemini adapter keeps its own internal limiter
      // (AC-05 parity), so direct calls are limited twice: the neutral
      // defaults are generous so the internal one stays the binding limit.
      provide: LLM_PORT,
      useFactory: (
        llm: LlmConfig,
        config: ConfigService,
        geminiLimiter: GeminiRateLimiterService,
        alerts: LlmGatewayAlerts,
        limiter: RateLimiter,
        quota: TenantQuota,
      ): LlmPort => {
        if (llm.chatProvider === "openrouter" && llm.limits.dailySpendCapUsd === 0) {
          // Name only, never a value.
          new Logger("LlmGateway").warn(
            "LLM_TENANT_DAILY_SPEND_CAP_USD is 0: the per-tenant daily spend cap is disabled while chat runs on OpenRouter",
          );
        }
        const adapter: LlmPort =
          llm.chatProvider === "openrouter" && llm.openrouter
            ? new OpenRouterLlmAdapter(llm.openrouter, alerts)
            : new GeminiLlmAdapter(config, geminiLimiter);
        return new LimitedLlmPort(adapter, {
          limiter,
          quota,
          cap: new DailySpendCap(llm.limits.dailySpendCapUsd),
          alerts,
          retryAfterMs: llm.limits.retryAfterMs,
          holdBoundMs: llm.limits.holdBoundMs,
        });
      },
      inject: [
        LLM_CONFIG,
        ConfigService,
        GeminiRateLimiterService,
        LLM_GATEWAY_ALERTS,
        LLM_RATE_LIMITER,
        LLM_TENANT_QUOTA,
      ],
    },
    GeminiEmbeddingAdapter,
    {
      // Only built when EMBEDDING_PROVIDER=openrouter AND the committed
      // attestation validated at config load (otherwise the boot already
      // failed). There is no Gemini fallback behind it (D-04).
      provide: OPENROUTER_EMBEDDING_ADAPTER,
      useFactory: (llm: LlmConfig, alerts: LlmGatewayAlerts): OpenRouterEmbeddingAdapter | null =>
        llm.embeddingProvider === "openrouter" && llm.embeddingGateway
          ? new OpenRouterEmbeddingAdapter(
              llm.embeddingGateway,
              llm.embeddingGateway.attestation,
              alerts as EmbeddingGatewayAlerts,
            )
          : null,
      inject: [LLM_CONFIG, LLM_GATEWAY_ALERTS],
    },
    {
      // Retrying(Limited(adapter)): each attempt re-acquires a slot. v1 chain
      // is unchanged; the v2 chain shares the same limiter and quota.
      provide: EMBEDDING_PORT,
      useFactory: (
        llm: LlmConfig,
        gemini: GeminiEmbeddingAdapter,
        openrouter: OpenRouterEmbeddingAdapter | null,
        limiter: RateLimiter,
        quota: TenantQuota,
      ): EmbeddingPort => {
        // One cap shared by v1 and v2: a tenant's day is measured once (BR-03).
        const tenantCap: EmbeddingTenantCapDeps = {
          cap: new DailySpendCap(llm.limits.embeddingTenantDailyTokenCap),
          capTokens: llm.limits.embeddingTenantDailyTokenCap,
          mode: llm.limits.embeddingTenantCapMode,
        };
        const v1 = new RetryingEmbeddingPort(
          new LimitedEmbeddingPort(openrouter ?? gemini, {
            limiter,
            quota,
            retryAfterMs: llm.limits.retryAfterMs,
            tenantCap,
          }),
          {
            boundMs: llm.limits.embeddingBoundMs,
            batchBoundMs: llm.limits.embeddingBatchBoundMs,
          },
        );
        // Never falls back across versions (D-04): v2 off means v2 requests fail.
        return new VersionedEmbeddingPort(v1, buildEmbeddingV2Port(llm, { limiter, quota, tenantCap }));
      },
      inject: [
        LLM_CONFIG,
        GeminiEmbeddingAdapter,
        OPENROUTER_EMBEDDING_ADAPTER,
        LLM_RATE_LIMITER,
        LLM_TENANT_QUOTA,
      ],
    },
  ],
  exports: [LLM_PORT, EMBEDDING_PORT, LLM_CONFIG],
})
export class LlmModule {}
