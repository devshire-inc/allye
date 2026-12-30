import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export type GeminiResourceType = "embedding" | "flash";

export interface ResourceStatus {
  currentRPM: number;
  maxRPM: number;
  currentRPD: number;
  maxRPD: number;
  inCooldown: boolean;
  cooldownEndsAt: Date | null;
}

export class GeminiRateLimitError extends Error {
  constructor(
    public readonly resourceType: GeminiResourceType,
    public readonly retryAfterMs?: number,
  ) {
    super(`Gemini ${resourceType} rate limit exceeded`);
    this.name = "GeminiRateLimitError";
  }
}

interface ResourceConfig {
  maxRPM: number;
  maxRPD: number;
}

interface ResourceState {
  minuteTimestamps: number[];
  dailyTimestamps: number[];
  cooldownEndsAt: number | null;
}

@Injectable()
export class GeminiRateLimiterService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("GeminiRateLimiter");
  private readonly minuteWindowMs = 60_000;
  private readonly dayWindowMs = 24 * 60 * 60 * 1000;
  private readonly cleanupIntervalMs = 5 * 60 * 1000;

  private cleanupInterval: NodeJS.Timeout | null = null;
  private cooldownMs = 60_000;
  private enabled = true;

  private readonly resourceConfigs: Record<GeminiResourceType, ResourceConfig> = {
    embedding: { maxRPM: 12, maxRPD: 1400 },
    flash: { maxRPM: 12, maxRPD: 1400 },
  };

  private readonly resourceStates: Record<GeminiResourceType, ResourceState> = {
    embedding: {
      minuteTimestamps: [],
      dailyTimestamps: [],
      cooldownEndsAt: null,
    },
    flash: {
      minuteTimestamps: [],
      dailyTimestamps: [],
      cooldownEndsAt: null,
    },
  };

  constructor(private readonly configService: ConfigService) {}

  onModuleInit(): void {
    this.enabled = this.getBooleanConfig("GEMINI_RATE_LIMITER_ENABLED", true);
    this.cooldownMs = this.getNumberConfig("GEMINI_COOLDOWN_MS", 60_000);

    this.resourceConfigs.embedding.maxRPM = this.getNumberConfig(
      "GEMINI_EMBEDDING_RPM",
      12,
    );
    this.resourceConfigs.embedding.maxRPD = this.getNumberConfig(
      "GEMINI_EMBEDDING_RPD",
      1400,
    );

    this.resourceConfigs.flash.maxRPM = this.getNumberConfig(
      "GEMINI_FLASH_RPM",
      12,
    );
    this.resourceConfigs.flash.maxRPD = this.getNumberConfig(
      "GEMINI_FLASH_RPD",
      1400,
    );

    this.cleanupInterval = setInterval(() => {
      this.cleanupOldEntries();
    }, this.cleanupIntervalMs);

    this.logger.log(
      `Initialized (enabled=${this.enabled}) embedding[rpm=${this.resourceConfigs.embedding.maxRPM}, rpd=${this.resourceConfigs.embedding.maxRPD}] flash[rpm=${this.resourceConfigs.flash.maxRPM}, rpd=${this.resourceConfigs.flash.maxRPD}] cooldownMs=${this.cooldownMs}`,
    );
  }

  onModuleDestroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  canProceed(type: GeminiResourceType): boolean {
    if (!this.enabled) {
      return true;
    }

    const now = Date.now();
    this.pruneResource(type, now);

    if (this.isInCooldown(type)) {
      return false;
    }

    const config = this.resourceConfigs[type];
    const state = this.resourceStates[type];
    return (
      state.minuteTimestamps.length < config.maxRPM &&
      state.dailyTimestamps.length < config.maxRPD
    );
  }

  async acquire(type: GeminiResourceType): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const now = Date.now();
    this.pruneResource(type, now);

    if (this.isInCooldown(type)) {
      const retryAfterMs = Math.max(
        0,
        (this.resourceStates[type].cooldownEndsAt ?? now) - now,
      );
      this.logger.warn(
        `Acquire blocked (${type}): resource in cooldown for ${retryAfterMs}ms`,
      );
      throw new GeminiRateLimitError(type, retryAfterMs);
    }

    const config = this.resourceConfigs[type];
    const state = this.resourceStates[type];

    if (state.minuteTimestamps.length >= config.maxRPM) {
      const retryAfterMs = this.getRetryAfterForMinuteWindow(state, now);
      this.logger.warn(
        `Acquire blocked (${type}): RPM exceeded (${state.minuteTimestamps.length}/${config.maxRPM})`,
      );
      throw new GeminiRateLimitError(type, retryAfterMs);
    }

    if (state.dailyTimestamps.length >= config.maxRPD) {
      const retryAfterMs = this.getRetryAfterForDailyWindow(state, now);
      this.logger.warn(
        `Acquire blocked (${type}): RPD exceeded (${state.dailyTimestamps.length}/${config.maxRPD})`,
      );
      throw new GeminiRateLimitError(type, retryAfterMs);
    }
  }

  record(type: GeminiResourceType): void {
    if (!this.enabled) {
      return;
    }

    const now = Date.now();
    const state = this.resourceStates[type];
    state.minuteTimestamps.push(now);
    state.dailyTimestamps.push(now);
  }

  handleRateLimitHit(type: GeminiResourceType, retryAfterMs?: number): void {
    if (!this.enabled) {
      return;
    }

    const cooldownDuration = retryAfterMs ?? this.cooldownMs;
    const endsAt = Date.now() + Math.max(0, cooldownDuration);
    this.resourceStates[type].cooldownEndsAt = endsAt;

    this.logger.warn(
      `Cooldown activated for ${type} (${cooldownDuration}ms), ends at ${new Date(endsAt).toISOString()}`,
    );
  }

  isInCooldown(type: GeminiResourceType): boolean {
    if (!this.enabled) {
      return false;
    }

    const state = this.resourceStates[type];
    if (!state.cooldownEndsAt) {
      return false;
    }

    const now = Date.now();
    if (now < state.cooldownEndsAt) {
      return true;
    }

    this.logger.log(`Cooldown ended for ${type}`);
    state.cooldownEndsAt = null;
    return false;
  }

  getStatus(): { embedding: ResourceStatus; flash: ResourceStatus } {
    const now = Date.now();
    this.pruneAll(now);

    return {
      embedding: this.toResourceStatus("embedding"),
      flash: this.toResourceStatus("flash"),
    };
  }

  private cleanupOldEntries(): void {
    this.pruneAll(Date.now());
  }

  private pruneAll(now: number): void {
    this.pruneResource("embedding", now);
    this.pruneResource("flash", now);
  }

  private pruneResource(type: GeminiResourceType, now: number): void {
    const state = this.resourceStates[type];
    state.minuteTimestamps = state.minuteTimestamps.filter(
      (ts) => now - ts < this.minuteWindowMs,
    );
    state.dailyTimestamps = state.dailyTimestamps.filter(
      (ts) => now - ts < this.dayWindowMs,
    );
  }

  private toResourceStatus(type: GeminiResourceType): ResourceStatus {
    const state = this.resourceStates[type];
    const config = this.resourceConfigs[type];

    return {
      currentRPM: state.minuteTimestamps.length,
      maxRPM: config.maxRPM,
      currentRPD: state.dailyTimestamps.length,
      maxRPD: config.maxRPD,
      inCooldown: this.isInCooldown(type),
      cooldownEndsAt: state.cooldownEndsAt
        ? new Date(state.cooldownEndsAt)
        : null,
    };
  }

  private getRetryAfterForMinuteWindow(state: ResourceState, now: number): number {
    const oldestInMinuteWindow = state.minuteTimestamps[0];
    if (!oldestInMinuteWindow) {
      return this.minuteWindowMs;
    }

    return Math.max(0, oldestInMinuteWindow + this.minuteWindowMs - now);
  }

  private getRetryAfterForDailyWindow(state: ResourceState, now: number): number {
    const oldestInDailyWindow = state.dailyTimestamps[0];
    if (!oldestInDailyWindow) {
      return this.dayWindowMs;
    }

    return Math.max(0, oldestInDailyWindow + this.dayWindowMs - now);
  }

  private getNumberConfig(key: string, defaultValue: number): number {
    const rawValue = this.configService.get<string | number | undefined>(key);
    if (rawValue === undefined || rawValue === null) {
      return defaultValue;
    }

    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return defaultValue;
    }

    return Math.floor(parsed);
  }

  private getBooleanConfig(key: string, defaultValue: boolean): boolean {
    const rawValue = this.configService.get<string | boolean | undefined>(key);
    if (rawValue === undefined || rawValue === null) {
      return defaultValue;
    }

    if (typeof rawValue === "boolean") {
      return rawValue;
    }

    return rawValue.toLowerCase() !== "false";
  }
}
